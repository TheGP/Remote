const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const providers = require('../providers.cjs');
const pool = require('../agent-pool.cjs');
const links = require('../links.cjs');
const conversationModule = require('../conversation-state.cjs');
const { stateKey } = require('../sync-state.cjs');

async function fixture(t, saved, ids = ['codex'], savedPreferences, prepare) {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-codex-startup-'));
  const directory = path.join(appData, 'Remote Codex');
  fs.mkdirSync(directory);
  const paths = { appData };
  const file = path.join(directory, 'connection.json');
  if (saved !== undefined) fs.writeFileSync(file, saved);
  if (savedPreferences !== undefined) fs.writeFileSync(path.join(directory, 'preferences.json'), JSON.stringify(savedPreferences));
  prepare?.(directory);
  const app = new EventEmitter(), ipcMain = new EventEmitter();
  const windows = [], exits = [], attempts = [], errors = [], notifications = [], intervals = [], openedURLs = [], adapters = new Map(), handlers = new Map(), connectErrors = new Map();
  const menus = [], copied = [], revealed = [], menuErrors = [];
  let connection, conversations, ready;
  class ConversationState extends conversationModule.ConversationState {
    constructor(options) { super(options); conversations = this; }
  }
  Object.assign(app, { requestSingleInstanceLock: () => true, whenReady: () => ({ then: start => ready = Promise.resolve().then(start) }), getPath: name => paths[name], setPath: (name, value) => { paths[name] = value; }, setName: name => { app.name = name; }, getVersion: () => 'test', getApplicationNameForProtocol: () => 'Test editor', exit: code => exits.push(code), dock: { setIcon() {} } });
  ipcMain.handle = (name, handler) => { assert.ok(!handlers.has(name), name); handlers.set(name, handler); };
  ipcMain.removeHandler = name => handlers.delete(name);
  class BrowserWindow extends EventEmitter {
    constructor() {
      super(); this.webContents = new EventEmitter();
      this.webContents.session = { setPermissionRequestHandler() {} };
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.send = (_name, message) => notifications.push(message);
      this.isDestroyed = () => false;
      this.loadFile = file => { this.file = file; };
      windows.push(this);
    }
  }
  class Connection extends pool.AgentPool {
    constructor() {
      super(Object.fromEntries(ids.map(id => [id, {
        id, name: id, methods: [...providers.rendererMethods, 'fs/readFile'],
        options: value => providers.connectionOptions({ ...value, provider: 'codex' }),
        create() {
          const adapter = new EventEmitter();
          Object.assign(adapter, {
            ready: false, disconnects: 0, answers: [],
            async connect(options) { attempts.push(options); if (connectErrors.has(id)) throw connectErrors.get(id); adapter.ready = true; return {}; },
            async respond(nativeId, result) { adapter.answers.push({ nativeId, result }); },
            disconnect() { adapter.ready = false; adapter.disconnects++; adapter.emit('disconnected'); }
          });
          adapters.set(id, adapter); return adapter;
        }
      }]))); connection = this;
    }
  }
  const electron = {
    app, ipcMain, BrowserWindow, powerMonitor: new EventEmitter(), powerSaveBlocker: { start: () => 1, stop() {} },
    Menu: { buildFromTemplate: template => ({ popup: () => menus.push(Array.from(template)) }), setApplicationMenu() {} },
    shell: { openExternal: async url => { openedURLs.push(url); }, showItemInFolder: file => revealed.push(file) },
    clipboard: { writeText: text => copied.push(text) },
    dialog: { showErrorBox: (title, message) => menuErrors.push({ title, message }) }
  };
  const main = path.resolve(__dirname, '../main.cjs'), realRequire = createRequire(main);
  app.quit = () => app.emit('before-quit', { preventDefault() {} });
  t.after(() => { app.quit(); fs.rmSync(appData, { recursive: true, force: true }); });
  vm.runInNewContext(fs.readFileSync(main, 'utf8'), {
    require: name => name === 'electron' ? electron : name === './agent-pool.cjs' ? { ...pool, AgentPool: Connection } : name === './conversation-state.cjs' ? { ...conversationModule, ConversationState } : name === './links.cjs' ? { ...links, openFileLink: (value, options) => links.openFileLink(value, { ...options, sshHost: async settings => settings.host }) } : realRequire(name),
    __dirname: path.dirname(main), process: { platform: process.platform, argv: [] },
    console: { error: error => errors.push(String(error)) }, Buffer, setInterval: (...args) => { intervals.push(args[0]); return setInterval(...args); }, clearInterval, setImmediate, setTimeout, clearTimeout
  }, { filename: main });
  await ready;
  assert.deepEqual(errors, []); assert.deepEqual(exits, []); assert.equal(windows.length, 1);
  assert.equal(app.name, 'Remote');
  assert.equal(paths.userData, directory);
  assert.equal(paths.sessionData, directory);
  const event = { sender: windows[0].webContents, senderFrame: { url: pathToFileURL(windows[0].file).href } };
  return { file, directory, attempts, adapters, connection, conversations, dialog: electron.dialog, notifications, intervals, openedURLs, connectErrors, menus, copied, revealed, menuErrors, powerMonitor: electron.powerMonitor, quit: app.quit, send: (name, ...args) => { const request = { ...event }; ipcMain.emit(name, request, ...args); return request.returnValue; }, request: (name, ...args) => handlers.get(name)(event, ...args) };
}

test('rejected AI titles and results overtaken by a synced rename never write a provider name', async t => {
  const titles = require('../titles.cjs');
  let generate = () => null;
  t.mock.method(titles, 'titleKey', () => 'test');
  t.mock.method(titles, 'generateTitle', async () => generate());
  const f = await fixture(t);
  f.conversations.tick = async () => {};
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const { shared, sync } = f.conversations, id = 'title-race', machine = 'access:local';
  Object.defineProperty(shared, 'enabled', { value: true });
  sync.load();
  const writes = [];
  f.adapters.get('codex').call = async (method, params) => {
    if (method === 'thread/name/set') writes.push(params);
    return { thread: { id, name: null } };
  };
  assert.equal((await f.request('title', id, 'A prompt with logs')).rejected, true);
  generate = () => {
    sync.state.entries[stateKey('thread', machine, id)] = { kind: 'thread', machine, id, manualName: true, value: { id, name: 'My title' }, revision: 2 };
    return 'AI title';
  };
  assert.equal(await f.request('title', id, 'A prompt with logs', true), null);
  assert.deepEqual(writes, []);
});

test('pin logs distinguish sidebar and sync changes and record only successful changes', async t => {
  const f = await fixture(t);
  const host = `user@sk-staging.${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.example`;
  const { options: { machine } } = await f.request('connect', { mode: 'ssh', host, port: 22, cwd: '/remote' });
  assert.ok(machine.length > 200);
  const threadId = 'pinned-chat', turnId = 'saved-turn', itemId = 'saved-message';
  const unpin = () => f.request('save-preferences', { messagePin: { machine, threadId, itemId, pinned: false } });
  f.request('set-pin', threadId, true);
  f.request('save-preferences', { messagePin: { machine, threadId, turnId, itemId, preview: 'Private message preview', pinned: true } });

  const rename = fs.renameSync;
  const failSaves = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(f.directory, 'pins.json') || to === path.join(f.directory, 'preferences.json')) throw new Error('Disk full');
    return rename(from, to);
  });
  assert.throws(() => f.request('set-pin', threadId, false), /Disk full/);
  assert.throws(unpin, /Disk full/);
  failSaves.mock.restore();

  for (let i = 0; i < 2; i++) {
    f.request('set-pin', threadId, false);
    unpin();
  }
  for (const value of [true, true, false]) f.conversations.apply({ kind: 'pin', machine, id: threadId, value });
  const logs = path.join(f.directory, 'logs');
  const log = fs.readFileSync(path.join(logs, 'pins', 'diagnostics.log'), 'utf8');
  assert.ok(!fs.readFileSync(path.join(logs, 'diagnostics.log'), 'utf8').includes('.unpinned'));
  const changes = log.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(changes.every(entry => Number.isFinite(Date.parse(entry.at))));
  assert.deepEqual(changes.map(({ at, ...entry }) => entry), [
    { event: 'conversation.pinned', machine, threadId, source: 'sidebar' },
    { event: 'conversation.unpinned', machine, threadId, source: 'sidebar' },
    { event: 'message.unpinned', machine, threadId, turnId, itemId },
    { event: 'conversation.pinned', machine, threadId, source: 'sync' },
    { event: 'conversation.unpinned', machine, threadId, source: 'sync' }
  ]);
  assert.ok(!log.includes('Private message preview'));
});

test('file-link menu reveals existing local files and retains copy-only behavior for other links', async t => {
  const f = await fixture(t);
  const file = path.join(f.directory, 'local file.txt');
  fs.writeFileSync(file, 'hello');
  const context = { machine: 'access:local', cwd: '/old/project', threadId: 'mapped-chat' };
  f.conversations.fileMapping = threadId => threadId === context.threadId ? { root: f.directory, roots: ['/old/project'] } : null;
  await f.request('link-menu', 'local%20file.txt#L11C3', context);
  const menu = f.menus.at(-1);
  assert.deepEqual(menu.map(item => item.label), ['Copy link', 'Open containing folder']);
  menu[0].click(); await menu[1].click();
  assert.deepEqual(f.copied, [file + ':11:3']);
  assert.deepEqual(f.revealed, [file]);

  for (const link of ['https://example.com/a', 'missing.txt', '.']) {
    await f.request('link-menu', link, context);
    assert.deepEqual(f.menus.at(-1).map(item => item.label), ['Copy link']);
  }
  await f.request('connect', { mode: 'ssh', host: 'user@fixture-host', port: 22, cwd: '/remote/project' });
  await menu[1].click();
  assert.deepEqual(f.revealed, [file]);
  assert.match(f.menuErrors.at(-1).message, /machine changed/);
  await f.request('link-menu', pathToFileURL(file).href, { machine: 'access:user@fixture-host:22', cwd: '/remote/project' });
  assert.deepEqual(f.menus.at(-1).map(item => item.label), ['Copy link']);
});

test('clicking a mapped local folder opens the file manager through the normal link IPC', async t => {
  const f = await fixture(t, undefined, ['codex'], { theme: 'system', startupProjects: {}, fileOpener: 'gitferry' });
  const folder = path.join(f.directory, 'folder with spaces'); fs.mkdirSync(folder);
  const context = { machine: 'access:local', cwd: '/peer/project', threadId: 'folder-chat' };
  f.conversations.fileMapping = id => id === context.threadId ? { root: f.directory, roots: ['/peer/project'] } : null;
  await f.request('open-link', '/peer/project/folder%20with%20spaces', context);
  assert.deepEqual(f.revealed, [folder]);
  assert.deepEqual(f.openedURLs, []);
  await assert.rejects(async () => f.request('open-link', '/peer/project/folder%20with%20spaces', { ...context, machine: 'access:other:22' }), /machine changed/);
  await f.request('connect', { mode: 'ssh', host: 'user@fixture-host', port: 22, cwd: '/peer/project' });
  await f.request('open-link', pathToFileURL(folder).href, { machine: 'access:user@fixture-host:22', cwd: '/peer/project' });
  assert.deepEqual(f.revealed, [folder]);
  assert.equal(f.openedURLs.length, 1);
});

test('only explicit workflow removal survives shortcut saves and reorders', async t => {
  const flow = { id: 'a', label: 'Review', prompt: 'Check', mode: 'fill', workflow: { condition: 'Clean', steps: ['Fix'], maxIterations: 5 } };
  const simple = { id: 'b', label: 'B', prompt: 'Prompt B' };
  const f = await fixture(t, undefined, ['codex'], { theme: 'system', startupProjects: {}, shortcuts: [flow, simple] });
  const { sync, shared } = f.conversations;
  Object.defineProperty(shared, 'enabled', { value: true });
  sync.soon = () => {};
  const save = patch => f.request('save-preferences', patch, f.request('preferences').shortcuts);
  const pending = () => sync.state.pending.find(op => op.kind === 'shortcuts');
  assert.throws(() => save({ shortcuts: [], removeWorkflowId: simple.id }), /workflow changed/);
  save({ shortcuts: [simple], removeWorkflowId: flow.id });
  assert.deepEqual(pending().removedWorkflowIds, [flow.id]);
  save({ shortcuts: [simple, flow] });
  save({ shortcutMove: { id: flow.id, targetId: simple.id, after: false } });
  assert.equal(pending().removedWorkflowIds, undefined);
});

test('desktop workflow edits reject stale snapshots and can retry a failed outbox save', async t => {
  const flow = { id: 'review', label: 'Review', prompt: 'Check', mode: 'fill', workflow: { condition: 'Clean', steps: ['Fix'], maxIterations: 5 } };
  const f = await fixture(t, undefined, ['codex'], { theme: 'system', startupProjects: {}, shortcuts: [flow] });
  const { sync, shared } = f.conversations;
  Object.defineProperty(shared, 'enabled', { value: true });
  sync.soon = () => {};
  const original = f.request('preferences').shortcuts;
  const updated = [{ ...flow, workflow: { ...flow.workflow, steps: ['Fix', 'Test'] } }];
  const key = stateKey('shortcuts', 'access:local', 'shortcuts');
  await sync.applyEntry({ key, kind: 'shortcuts', machine: 'access:local', id: 'shortcuts', value: updated, revision: 2 });
  const remove = base => f.request('save-preferences', { shortcuts: [], removeWorkflowId: flow.id }, base);
  assert.throws(() => remove(original), /Shortcuts changed/);
  assert.throws(() => f.request('save-preferences', { shortcuts: [flow] }, original), /Shortcuts changed/);
  assert.deepEqual(f.request('preferences').shortcuts, updated);
  const failed = t.mock.method(sync, 'savePending', () => { throw new Error('Outbox full'); });
  assert.throws(() => remove(updated), /Outbox full/);
  failed.mock.restore();
  assert.deepEqual(f.request('preferences').shortcuts, updated);
  assert.equal(sync.state.pending.length, 0);
  assert.deepEqual(remove(updated).shortcuts, []);
  assert.deepEqual(sync.state.pending[0].removedWorkflowIds, [flow.id]);
  assert.equal(sync.state.pending[0].base, 2);
});

test('a shortcut move keeps the old order until the outbox saves, including on a full disk', async t => {
  const initial = [{ id: 'a', label: 'A', prompt: 'Prompt A' }, { id: 'b', label: 'B', prompt: 'Prompt B' }, { id: 'c', label: 'C', prompt: 'Prompt C' }];
  const saved = { theme: 'system', startupProjects: {}, shortcuts: initial };
  const f = await fixture(t, undefined, ['codex'], saved);
  const { sync, shared } = f.conversations;
  Object.defineProperty(shared, 'enabled', { value: true, configurable: true });
  sync.soon = () => {};
  sync.load();
  const key = stateKey('shortcuts', 'access:local', 'shortcuts');
  await sync.applyEntry({ key, kind: 'shortcuts', machine: 'access:local', id: 'shortcuts', value: initial, revision: 1 });
  sync.save();
  sync.capture('pin', 'access:local', 'another-chat', true);
  const previousPending = structuredClone(sync.state.pending);
  const preferencesFile = path.join(f.directory, 'preferences.json');
  const outbox = sync.file + '.outbox', open = fs.openSync, write = fs.writeFileSync;
  let diskFull = false;
  const outboxOpen = t.mock.method(fs, 'openSync', (...args) => {
    if (args[0] === outbox + '.tmp') diskFull = true;
    return open(...args);
  });
  const failedWrite = t.mock.method(fs, 'writeFileSync', (...args) => {
    if (diskFull) throw Object.assign(new Error('Disk full writing shortcut outbox'), { code: 'ENOSPC' });
    return write(...args);
  });
  const move = { shortcutMove: { id: 'a', targetId: 'b', after: true } };
  assert.throws(() => f.request('save-preferences', move), { code: 'ENOSPC' });
  assert.equal(failedWrite.mock.callCount(), 2, 'A failed outbox save attempted another disk write to restore preferences');
  outboxOpen.mock.restore(); failedWrite.mock.restore();
  assert.deepEqual(f.request('preferences').shortcuts, initial);
  assert.equal(fs.existsSync(preferencesFile + '.tmp'), false);
  assert.deepEqual(sync.state.pending, previousPending);
  const reloaded = new sync.constructor({ directory: sync.directory, shared, apply: sync.apply });
  reloaded.load();
  assert.deepEqual(reloaded.state.pending, previousPending);
  const rename = fs.renameSync;
  const failedPublish = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === preferencesFile) throw new Error('Could not replace preferences');
    return rename(from, to);
  });
  const firstMove = [initial[1], initial[0], initial[2]];
  const queued = f.request('save-preferences', move);
  assert.equal(queued.shortcutMoveQueued, true);
  assert.deepEqual(queued.shortcuts, firstMove);
  assert.deepEqual(JSON.parse(fs.readFileSync(preferencesFile, 'utf8')).shortcuts, initial);
  assert.deepEqual(f.request('preferences').shortcuts, firstMove);
  const latest = [initial[1], initial[2], initial[0]];
  assert.deepEqual(f.request('save-preferences', { shortcutMove: { id: 'c', targetId: 'a', after: false } }).shortcuts, latest);
  const restarted = new sync.constructor({ directory: sync.directory, shared, apply: sync.apply, applyShortcutMove: sync.applyShortcutMove });
  restarted.load();
  assert.deepEqual(restarted.pendingShortcutMove()?.value, latest);

  const pushed = [];
  shared.online = async () => {};
  t.mock.method(shared.bridge, 'call', async (method, params) => {
    if (method === 'state-pull') return { entries: [], cursor: 0, more: false };
    assert.equal(method, 'state-push');
    pushed.push(...params.operations);
    return params.operations.map(op => ({ opId: op.opId, revision: 2 }));
  });
  await sync.tick();
  assert.deepEqual(pushed.map(op => op.kind), ['pin'], 'An unwritable shortcut order blocked other sync or reached the server before saving locally');
  assert.deepEqual(f.request('preferences').shortcuts, latest);
  assert.equal(f.request('preferences').shortcutMoveQueued, true);
  failedPublish.mock.restore();

  Object.defineProperty(shared, 'enabled', { value: false });
  await f.conversations.tick();
  assert.deepEqual(JSON.parse(fs.readFileSync(preferencesFile, 'utf8')).shortcuts, latest);
  assert.equal(f.request('preferences').shortcutMoveQueued, undefined);
  assert.deepEqual(sync.pendingShortcutMove()?.value, latest);
  Object.defineProperty(shared, 'enabled', { value: true });
  await sync.tick();
  assert.deepEqual(pushed.filter(op => op.kind === 'shortcuts').map(op => op.value), [latest]);
  assert.equal(sync.pendingShortcutMove(), null);
});

test('changed-file link IPC clamps remote lines through the owning provider and blocks malformed or stale reads', async t => {
  const f = await fixture(t, undefined, ['codex', 'sample']);
  const options = { mode: 'ssh', host: 'user@fixture-host', port: 22, cwd: '/srv/project' };
  await f.request('connect', options);
  const context = { machine: 'access:user@fixture-host:22', provider: 'sample', cwd: '/srv/project', clampLine: true };
  const reads = [];
  let dataBase64 = Buffer.from('first\r\nsecond\rthird').toString('base64');
  f.adapters.get('codex').call = async () => { throw new Error('The file read reached the wrong provider'); };
  f.adapters.get('sample').call = async (method, params) => { reads.push({ method, params: { ...params } }); return { dataBase64 }; };
  await f.request('open-link', 'changed.ts:99:17', context);
  assert.deepEqual(reads, [{ method: 'fs/readFile', params: { path: '/srv/project/changed.ts' } }]);
  assert.equal(f.openedURLs[0], 'vscode://vscode-remote/ssh-remote+user%40fixture-host/srv/project/changed.ts:3:1');
  dataBase64 = '';
  await f.request('open-link', 'empty.ts:99:17', context);
  assert.equal(f.openedURLs[1], 'vscode://vscode-remote/ssh-remote+user%40fixture-host/srv/project/empty.ts:1:1');
  await f.request('open-link', 'explicit.ts:99:17', { ...context, clampLine: 'true' });
  assert.equal(reads.length, 2);
  assert.equal(f.openedURLs[2], 'vscode://vscode-remote/ssh-remote+user%40fixture-host/srv/project/explicit.ts:99:17');
  dataBase64 = 'not-valid-base64';
  await assert.rejects(f.request('open-link', 'malformed.ts:99', context), /Could not read the current file/);
  assert.equal(f.openedURLs.length, 3);
  const beforeStale = reads.length;
  await assert.rejects(async () => f.request('open-link', 'stale.ts:99', { ...context, machine: 'access:other-host:22' }), /machine changed/);
  assert.equal(reads.length, beforeStale);
  assert.equal(f.openedURLs.length, 3);

  let resolveRead;
  f.adapters.get('sample').call = (_method, _params) => new Promise(resolve => { resolveRead = resolve; });
  const pending = f.request('open-link', 'pending.ts:99', context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof resolveRead, 'function');
  await f.request('connect', { ...options, host: 'other-host' });
  resolveRead({ dataBase64: Buffer.from('first\nsecond').toString('base64') });
  await assert.rejects(pending, /connection changed|machine changed/i);
  assert.equal(f.openedURLs.length, 3);
});

for (const [label, saved] of [
  ['malformed JSON', '{invalid-json'],
  ['unknown provider', JSON.stringify({ provider: 'missing-provider', mode: 'local' })],
  ['invalid connection fields', JSON.stringify({ mode: 'ssh', host: '-bad-host' })]
]) test(`startup with ${label} opens a repairable window without connecting or replacing the saved file`, async t => {
  const f = await fixture(t, saved);
  assert.match(f.request('settings').settingsError, /Saved connection settings could not be loaded/);
  assert.deepEqual(f.attempts, []); assert.equal(fs.readFileSync(f.file, 'utf8'), saved);
  await assert.rejects(f.request('connect', { provider: 'missing-provider' }), /Unsupported coding agent/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), saved); assert.deepEqual(f.attempts, []);
  const repaired = await f.request('connect', { provider: 'codex', mode: 'local', localCwd: f.directory });
  assert.equal(f.attempts.length, 1); assert.equal(repaired.options.settingsError, null);
  assert.equal(f.request('settings').settingsError, null);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).provider, 'codex');
  await new Promise(resolve => setImmediate(resolve));
});

test('first startup without a saved connection has no repair error or premature file write', async t => {
  const f = await fixture(t);
  assert.equal(f.request('settings').settingsError, null);
  assert.equal(fs.existsSync(f.file), false);
});

test('scheduled editors require a matching edit lock and machine, preserve settings, and reject stale saves', async t => {
  const f = await fixture(t);
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const thread = { id: 'edit-scheduled-chat', cwd: f.directory };
  const message = { machine: 'access:local', thread, text: 'Original', images: [], input: [{ type: 'text', text: 'Original' }], access: { sandbox: 'read-only', approvalPolicy: 'on-request' }, mode: 'default', turnSettings: { threadId: thread.id, model: 'original-model' } };
  const task = f.request('schedule-message', message, 1);
  assert.throws(() => f.request('scheduled-task', task.id), /Reopen/);
  const lock = f.request('edit-lock', thread.id);
  const saved = f.request('scheduled-task', task.id, lock);
  assert.deepEqual(saved.message.turnSettings, message.turnSettings);
  const patch = { text: 'Edited', runAt: new Date(Date.now() + 7200000).toISOString(), skills: [] };
  assert.throws(() => f.request('edit-scheduled-task', task.id, patch, 'wrong-lock'), /Reopen/);
  const updated = f.request('edit-scheduled-task', task.id, patch, lock);
  assert.equal(updated.id, task.id); assert.equal(updated.prompt, 'Edited');
  assert.deepEqual(updated.message.turnSettings, message.turnSettings);
  f.request('edit-lock', thread.id, lock);
  assert.throws(() => f.request('edit-scheduled-task', task.id, patch, lock), /Reopen/);
  const anotherLock = f.request('edit-lock', thread.id);
  await f.request('connect', { mode: 'ssh', host: 'another-test-server' });
  assert.throws(() => f.request('scheduled-task', task.id, anotherLock), /original machine/);
});

test('a failed machine switch clears its launch settings before connecting the original saved machine', async t => {
  const f = await fixture(t);
  const original = { mode: 'local', localCwd: f.directory };
  await f.request('connect', original);
  const saved = fs.readFileSync(f.file, 'utf8');
  f.connectErrors.set('codex', new Error('SSH unavailable'));
  await assert.rejects(f.request('connect', { mode: 'ssh', host: 'other-host' }), /SSH unavailable/);
  assert.equal(f.connection.session, null); assert.equal(f.connection.ready, false);
  assert.deepEqual(f.connection.launchOptions, []);
  assert.equal(fs.readFileSync(f.file, 'utf8'), saved);
  assert.equal(f.request('settings').mode, 'local');
  f.connectErrors.clear();
  const result = await f.request('connect', JSON.parse(saved));
  assert.deepEqual(f.attempts.map(attempt => attempt.mode), ['local', 'ssh', 'local']);
  assert.equal(result.options.mode, 'local'); assert.equal(result.options.localCwd, f.directory);
  assert.equal(f.connection.machine, 'access:local'); assert.ok(f.connection.ready);
});

test('reconnecting with a dead shortcut tunnel refreshes the agents only when idle', async t => {
  const f = await fixture(t);
  const options = { mode: 'local', localCwd: f.directory };
  await f.request('connect', options);
  const adapter = f.adapters.get('codex');
  Object.defineProperty(f.connection.conversationMcp, 'remoteFailed', { value: true });
  const threadId = 'busy', turn = { id: 'run', status: 'inProgress' };
  adapter.emit('notification', { method: 'turn/started', params: { threadId, turn } });
  assert.ok((await f.request('connect', options)).reused);
  assert.equal(adapter.disconnects, 0);
  adapter.emit('notification', { method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
  await f.request('connect', options);
  assert.notEqual(f.adapters.get('codex'), adapter);
  assert.equal(f.connection.conversationMcp.remoteFailed, false);
});

test('failed partial recovery preserves a healthy running chat and can retry the unavailable agent', async t => {
  const f = await fixture(t, undefined, ['codex', 'sample']);
  const options = { mode: 'local', localCwd: f.directory };
  await f.request('connect', options);
  const codex = f.adapters.get('codex'), session = f.connection.session;
  codex.emit('notification', { method: 'turn/started', params: { threadId: 'running-chat', turn: { id: 'running-turn' } } });
  const sample = f.adapters.get('sample'); sample.disconnect();
  sample.emit('notification', { method: 'connection/closed', params: { message: 'Sample stopped' } });
  f.connectErrors.set('sample', new Error('Sample unavailable'));
  const result = await f.request('connect', options);
  assert.equal(result.reused, true); assert.deepEqual(result.reconnected, []);
  assert.equal(f.connection.session, session); assert.equal(f.adapters.get('codex'), codex);
  assert.ok(codex.ready); assert.equal(codex.disconnects, 0);
  assert.equal(result.options.agents.find(agent => agent.id === 'sample').error, 'Sample unavailable');
  assert.equal(f.notifications.filter(message => message.method === 'connection/closed').length, 0);
  await assert.rejects(f.request('connect', { ...options, localCwd: path.join(f.directory, 'changed') }), /Finish or stop running tasks/);
  f.connectErrors.clear();
  assert.deepEqual((await f.request('connect', options)).reconnected, ['sample']);
  assert.equal(f.adapters.get('codex'), codex); assert.equal(codex.disconnects, 0);
});

test('unchanged connect and automatic recovery restart only the failed agent while another chat is running', async t => {
  const f = await fixture(t, undefined, ['codex', 'sample']);
  const options = { mode: 'local', localCwd: f.directory };
  await f.request('connect', options);
  const codex = f.adapters.get('codex');
  codex.emit('notification', { method: 'turn/started', params: { threadId: 'running-chat', turn: { id: 'running-turn' } } });
  const saved = fs.readFileSync(f.file, 'utf8'), session = f.connection.session;
  const failSample = () => {
    const adapter = f.adapters.get('sample'); adapter.disconnect();
    adapter.emit('notification', { method: 'connection/closed', params: { message: 'Sample stopped' } });
  };
  failSample();
  const result = await f.request('connect', options);
  assert.deepEqual(result.reconnected, ['sample']); assert.equal(result.reused, true);
  assert.ok(result.options.agents.every(agent => agent.connected));
  assert.equal(f.connection.session, session); assert.equal(f.adapters.get('codex'), codex); assert.equal(codex.disconnects, 0);
  assert.deepEqual(f.attempts.map(attempt => attempt.provider), ['codex', 'sample', 'sample']);
  assert.equal(fs.readFileSync(f.file, 'utf8'), saved);
  await assert.rejects(f.request('connect', { ...options, localCwd: path.join(f.directory, 'changed') }), /Finish or stop running tasks/);
  failSample(); f.intervals[1]();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.connection.describe('sample').connected);
  assert.deepEqual(f.attempts.map(attempt => attempt.provider), ['codex', 'sample', 'sample', 'sample']);
  assert.equal(codex.disconnects, 0); assert.equal(f.notifications.filter(message => message.method === 'providers/updated').length, 2);
});

test('disabled agent preferences are visible before startup and all-off settings survive restart', async t => {
  const saved = JSON.stringify({ mode: 'local', providerOptions: { codex: { enabled: false } } });
  const f = await fixture(t, saved);
  assert.equal(f.request('settings').agents[0].enabled, false); assert.equal(f.request('providers')[0].enabled, false);
  const off = await f.request('connect', f.request('settings'));
  assert.equal(off.connected, false); assert.equal(f.connection.ready, false); assert.equal(f.attempts.length, 0);
  const restarted = await fixture(t, fs.readFileSync(f.file, 'utf8'));
  assert.equal(restarted.request('settings').agents[0].enabled, false); assert.equal(restarted.attempts.length, 0);
  const enabled = await f.request('connect', { ...f.request('settings'), providerOptions: { codex: { enabled: true } } });
  assert.equal(enabled.connected, true); assert.equal(f.attempts.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).providerOptions.codex.enabled, true);
});

test('enabling another agent preserves active chats and questions; disabling its own running agent is rejected', async t => {
  const f = await fixture(t, undefined, ['codex', 'sample']);
  const original = { mode: 'local', localCwd: f.directory, providerOptions: { sample: { enabled: false } } };
  await f.request('connect', original);
  const codex = f.adapters.get('codex'), session = f.connection.session;
  codex.emit('notification', { method: 'turn/started', params: { threadId: 'working', turn: { id: 'turn' } } });
  codex.emit('notification', { id: 5, method: 'item/tool/requestUserInput', params: { threadId: 'working' } });
  const question = f.notifications.at(-1).id;
  const options = { ...original, providerOptions: { sample: { enabled: true } } };
  const enabled = await f.request('connect', options);
  assert.equal(enabled.reused, true); assert.deepEqual(enabled.reconnected, ['sample']);
  assert.equal(f.connection.session, session); assert.equal(f.adapters.get('codex'), codex); assert.equal(codex.disconnects, 0);
  assert.equal(f.notifications.filter(message => message.method === 'connection/closed').length, 0);
  await f.request('respond', question, { text: 'Continue' });
  assert.deepEqual(codex.answers, [{ nativeId: 5, result: { text: 'Continue' } }]);
  const saved = fs.readFileSync(f.file, 'utf8');
  await assert.rejects(f.request('connect', { ...options, providerOptions: { codex: { enabled: false }, sample: { enabled: true } } }), /this agent’s running tasks/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), saved); assert.equal(codex.disconnects, 0);
  const sample = f.adapters.get('sample');
  const disabled = await f.request('connect', original);
  assert.equal(disabled.connected, true); assert.equal(sample.disconnects, 1); assert.equal(codex.disconnects, 0);
  f.intervals[1](); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.adapters.get('sample'), sample); assert.equal(f.connection.describe('sample').enabled, false);
});

test('an agent enable failure is saved and reported without disconnecting unrelated running work', async t => {
  const f = await fixture(t, undefined, ['codex', 'sample']);
  const options = { mode: 'local', localCwd: f.directory, providerOptions: { sample: { enabled: false } } };
  await f.request('connect', options);
  const codex = f.adapters.get('codex'), session = f.connection.session;
  codex.emit('notification', { method: 'turn/started', params: { threadId: 'working', turn: { id: 'turn' } } });
  f.connectErrors.set('sample', new Error('Sample is unavailable'));
  const result = await f.request('connect', { ...options, providerOptions: { sample: { enabled: true } } });
  assert.equal(result.connected, true); assert.equal(result.options.agents.find(agent => agent.id === 'sample').error, 'Sample is unavailable');
  assert.equal(result.options.agents.find(agent => agent.id === 'sample').enabled, true);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).providerOptions.sample.enabled, true);
  assert.equal(f.connection.session, session); assert.equal(f.adapters.get('codex'), codex); assert.equal(codex.disconnects, 0);
  assert.equal(f.notifications.filter(message => message.method === 'connection/closed').length, 0);
});

test('failed agent settings writes leave runtime flags and unrelated running work unchanged', async t => {
  const f = await fixture(t, undefined, ['codex', 'sample']);
  const original = { mode: 'local', localCwd: f.directory, providerOptions: { sample: { enabled: false } } };
  await f.request('connect', original);
  const saved = fs.readFileSync(f.file, 'utf8'), codex = f.adapters.get('codex'), session = f.connection.session;
  codex.emit('notification', { method: 'turn/started', params: { threadId: 'working', turn: { id: 'turn' } } });
  const next = { ...original, providerOptions: { sample: { enabled: true } } };
  const write = fs.writeFileSync;
  fs.writeFileSync = (file, ...args) => {
    if (file === f.file + '.tmp') throw Object.assign(new Error('Settings disk is full'), { code: 'ENOSPC' });
    return write(file, ...args);
  };
  try { await assert.rejects(f.request('connect', next), /Settings disk is full/); }
  finally { fs.writeFileSync = write; }
  assert.equal(fs.readFileSync(f.file, 'utf8'), saved);
  const sample = f.request('settings').agents.find(agent => agent.id === 'sample');
  assert.equal(sample.enabled, false); assert.equal(sample.connected, false);
  assert.equal(f.connection.describe('sample').enabled, false); assert.equal(f.adapters.has('sample'), false);
  assert.equal(f.connection.session, session); assert.equal(f.adapters.get('codex'), codex); assert.equal(codex.disconnects, 0);
  assert.equal(f.notifications.filter(message => message.method === 'connection/closed').length, 0);
  const result = await f.request('connect', next);
  assert.equal(result.options.agents.find(agent => agent.id === 'sample').connected, true);
  assert.equal(codex.disconnects, 0);
});


test('reading later history clears its older visible completion without clearing unseen new turns', async t => {
  const f = await fixture(t);
  const { SharedScheduleDatabase } = require('../shared-schedules-host.cjs');
  const database = new SharedScheduleDatabase(path.join(f.directory, 'markers.sqlite'));
  t.after(() => database.close());
  const machine = 'access:local', id = 'read-chat'; let sequence = 0, receipt;
  const current = () => database.request('state-get', { kind: 'completion', machine, id }, 'test-device').result;
  const publish = (value, observedTurn) => database.request('state-push', { operations: [{ kind: 'completion', machine, id, value, observedTurn, opId: 'marker-' + ++sequence, base: current()?.revision || 0 }] }, 'test-device').result[0];
  f.conversations.catalog = () => current()?.value;
  f.conversations.sync.capture = (_kind, _machine, _id, value, _seed, observedTurn) => { receipt = publish(value, observedTurn); };
  publish({ status: 'completed', turnId: 'older-visible-turn' });
  const seen = ['older-visible-turn', 'newest-visible-turn'];
  const ack = f.send('save-conversation-state', { machine }, { field: 'completion', threadId: id, value: null, turnId: 'newest-visible-turn', seenTurnIds: seen });
  assert.equal(ack.ok, true); assert.equal(receipt.conflict, undefined);
  assert.equal(current().value, null);
  publish({ status: 'completed', turnId: 'new-unseen-turn' });
  const stale = f.send('save-conversation-state', { machine }, { field: 'completion', threadId: id, value: null, turnId: 'newest-visible-turn', seenTurnIds: seen });
  assert.equal(stale.ok, true); assert.equal(receipt.conflict, true);
  assert.equal(current().value.turnId, 'new-unseen-turn');
  const before = sequence;
  for (const seenTurnIds of ['bad', [null], [''], ['x'.repeat(201)], Array(1001).fill('a-turn')]) {
    const invalid = f.send('save-conversation-state', { machine }, { field: 'completion', threadId: id, value: null, seenTurnIds });
    assert.match(invalid.error, /Invalid observed conversation turns/);
  }
  assert.equal(sequence, before);
});

test('app restart recovers interrupted run markers per machine and provider without resuming conversations', async t => {
  const f = await fixture(t, undefined, ['codex', 'sample']);
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const codex = f.adapters.get('codex'), sample = f.adapters.get('sample');
  codex.emit('notification', { method: 'turn/started', params: { threadId: 'working-chat', turn: { id: 'old-turn' } } });
  codex.emit('notification', { method: 'turn/started', params: { threadId: 'working-chat', turn: { id: 'current-turn' } } });
  codex.emit('notification', { method: 'turn/completed', params: { threadId: 'working-chat', turn: { id: 'old-turn', status: 'completed' } } });
  sample.emit('notification', { method: 'turn/started', params: { threadId: 'sample-chat', turn: { id: 'sample-turn' } } });
  codex.emit('notification', { method: 'turn/started', params: { threadId: 'finished-chat', turn: { id: 'finished-turn' } } });
  codex.emit('notification', { method: 'turn/completed', params: { threadId: 'finished-chat', turn: { id: 'finished-turn', status: 'completed' } } });
  const ack = f.send('save-conversation-state', { machine: 'access:local' }, { field: 'completion', threadId: 'working-chat', value: null });
  assert.equal(ack.ok, true);
  assert.equal(f.request('preferences').activeRuns['access:local']['working-chat'].turnId, 'current-turn');
  f.quit();
  const saved = JSON.parse(fs.readFileSync(path.join(f.directory, 'preferences.json'), 'utf8'));
  const restarted = await fixture(t, undefined, ['codex', 'sample'], saved), recovered = restarted.request('preferences');
  assert.equal(recovered.conversationStates['access:local'].completions['working-chat'], 'interrupted');
  assert.equal(recovered.conversationStates['access:local'].completions['agent:sample:thread:sample-chat'], 'interrupted');
  assert.equal(recovered.conversationStates['access:local'].completions['finished-chat'], undefined);
  assert.equal(recovered.activeRuns, undefined); assert.deepEqual(restarted.attempts, []);
  const cleared = restarted.send('save-conversation-state', { machine: 'access:local' }, { field: 'completion', threadId: 'working-chat', value: null, turnId: 'current-turn' });
  assert.equal(cleared.ok, true);
  assert.equal(restarted.request('preferences').conversationStates['access:local'].completions['working-chat'], undefined);
  assert.equal(restarted.request('preferences').conversationStates['access:local'].completions['agent:sample:thread:sample-chat'], 'interrupted');
});

test('quit retains confirmed turns after uncertain starts and failed or queued follow-ups', async t => {
  const f = await fixture(t);
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const adapter = f.adapters.get('codex'), stops = [];
  const resumeOnQuit = { cwd: f.directory, sandbox: 'workspace-write', model: 'first' };
  const start = (threadId, model = 'first') => f.request('rpc', 'turn/start', { threadId, input: [] }, { resumeOnQuit: { ...resumeOnQuit, model } });
  const started = new Set();
  adapter.call = async (method, { threadId, turnId }) => {
    if (method === 'turn/interrupt') {
      stops.push(turnId);
      adapter.emit('notification', { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
      return {};
    }
    if (method !== 'turn/start') return {};
    if (['late', 'superseded', 'scheduled'].includes(threadId)) throw new Error('RPC timed out');
    if (started.has(threadId)) {
      if (threadId === 'busy') throw new Error('Already running');
      return { turn: { status: 'queued' } };
    }
    started.add(threadId);
    const turn = { id: threadId + '-turn', status: 'inProgress' };
    adapter.emit('notification', { method: 'turn/started', params: { threadId, turn } });
    if (threadId === 'timeout') throw new Error('RPC timed out');
    return { turn };
  };
  await assert.rejects(start('timeout'), /timed out/);
  await assert.rejects(start('late'), /timed out/);
  adapter.emit('notification', { method: 'turn/started', params: { threadId: 'late', turn: { id: 'late-turn' } } });
  await assert.rejects(start('superseded'), /timed out/);
  await f.request('rpc', 'review/start', { threadId: 'superseded' });
  adapter.emit('notification', { method: 'turn/started', params: { threadId: 'superseded', turn: { id: 'review' } } });
  await assert.rejects(start('scheduled'), /timed out/);
  f.conversations.shared.dispatching.add('scheduled');
  adapter.emit('rpc', { phase: 'started', method: 'turn/start', threadId: 'scheduled', requestId: 1 });
  f.conversations.shared.dispatching.delete('scheduled');
  adapter.emit('notification', { method: 'turn/started', params: { threadId: 'scheduled', turn: { id: 'scheduled-turn' } } });
  await start('busy');
  await start('queued');
  await assert.rejects(start('busy', 'second'), /Already running/);
  await start('queued', 'second');
  f.quit();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(stops.sort(), ['busy-turn', 'late-turn', 'queued-turn', 'timeout-turn']);
  const runs = f.request('preferences').activeRuns['access:local'];
  for (const id of ['busy', 'late', 'queued', 'timeout']) assert.deepEqual(structuredClone(runs[id].continuation), resumeOnQuit);
});

async function timedOutZCode(t) {
  const f = await fixture(t, undefined, ['codex', 'zcode']);
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const adapter = f.adapters.get('zcode'), stops = [], commands = new Map();
  adapter.call = async (method, { threadId, commandId, turnId }) => {
    if (method === 'turn/start') {
      commands.set(threadId, commandId);
      throw new Error('RPC timed out');
    }
    if (method === 'turn/interrupt') {
      stops.push(turnId);
      adapter.emit('notification', { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
    }
    return {};
  };
  const resumeOnQuit = { cwd: f.directory, sandbox: 'workspace-write' };
  const start = async threadId => {
    await assert.rejects(f.request('rpc', 'turn/start', { threadId: pool.agentId('zcode', 'thread', threadId), input: [] }, { resumeOnQuit }), /timed out/);
    assert.ok(commands.get(threadId));
    return commands.get(threadId);
  };
  return { f, adapter, stops, commands, resumeOnQuit, start };
}

test('a timed-out ZCode send only claims its own late command, never an unrelated queued turn', async t => {
  const { f, adapter, stops, commands, resumeOnQuit, start } = await timedOutZCode(t);
  for (const threadId of ['matching', 'other', 'delayed', 'guided']) {
    await start(threadId);
    const sourceCommandId = threadId === 'matching' ? commands.get(threadId) : threadId === 'other' ? 'native-queue' : undefined;
    adapter.emit('notification', { method: 'turn/started', params: { threadId, turn: { id: threadId, sourceCommandId, historyEpoch: 'log' } } });
  }
  const prompt = (threadId, turnId = threadId, historyEpoch = 'log', sourceCommandId = commands.get(threadId)) =>
    adapter.emit('notification', { method: 'item/started', params: { threadId, turnId, sourceCommandId, item: { id: sourceCommandId, type: 'userMessage', historyEpoch } } });
  prompt('other');
  prompt('guided', 'guided', 'log', 'native-queue');
  prompt('guided');
  prompt('delayed', 'unrelated');
  prompt('delayed', 'delayed', 'old-log');
  f.quit();
  assert.deepEqual(stops, ['matching']);
  prompt('delayed');
  assert.deepEqual(stops, ['matching', 'delayed']);
  const runs = f.request('preferences').activeRuns['access:local'];
  assert.equal(runs['agent:zcode:thread:other'].continuation, undefined);
  assert.equal(runs['agent:zcode:thread:guided'].continuation, undefined);
  assert.deepEqual(structuredClone(runs['agent:zcode:thread:delayed'].continuation),
    { ...resumeOnQuit, sourceCommandId: 'agent:zcode:turn:' + commands.get('delayed'), historyEpoch: 'log' });
  assert.equal(runs['agent:zcode:thread:matching'].continuation.sourceCommandId, 'agent:zcode:turn:' + commands.get('matching'));
});

for (const scenario of ['matching header', 'corrected command', 'conflicting header', 'header corrected after prompt', 'completion with first prompt']) {
  test('quit after a timed-out ZCode send and late ' + scenario, async t => {
    const { ZCodeConnection, threadId } = require('../zcode.cjs');
    const { f, adapter, stops, start } = await timedOutZCode(t);
    const zcode = new ZCodeConnection();
    zcode.on('notification', message => adapter.emit('notification', message));
    const runtime = { cwd: fs.realpathSync(f.directory), reviews: new Map() };
    const nativeId = threadId(runtime.cwd, 'chat'), id = pool.agentId('zcode', 'thread', nativeId);
    const commandId = await start(nativeId);
    const header = { kind: 'turnHeader', rowId: 1, turnId: 1, state: 'running' };
    const prompt = { kind: 'userInput', rowId: 2, turnId: 1, text: 'Ask', sourceCommandId: commandId };
    let previous;
    const project = (...rows) => {
      const state = { sessionId: 'chat', seq: (previous?.seq || 0) + 1, logEpoch: 'log', rows: { window: rows }, control: { phase: 'running' } };
      zcode.project(runtime, state, previous);
      previous = state;
    };
    const matches = scenario === 'matching header' || scenario === 'corrected command';
    project(scenario === 'corrected command' ? { ...header, sourceCommandId: 'native-queue' } : header);
    if (scenario === 'header corrected after prompt') project(header, prompt);
    if (matches) project({ ...header, sourceCommandId: commandId });
    else if (scenario === 'completion with first prompt') project({ ...header, state: 'completedSuccess' }, prompt);
    else project({ ...header, sourceCommandId: 'native-queue' }, prompt);
    f.quit();
    await new Promise(resolve => setImmediate(resolve));
    const run = f.request('preferences').activeRuns?.['access:local']?.[id];
    assert.equal(stops.length, matches ? 1 : 0);
    if (matches) assert.equal(run.continuation.sourceCommandId, pool.agentId('zcode', 'turn', commandId));
    else assert.equal(run?.continuation, undefined);
    if (scenario === 'completion with first prompt') {
      assert.equal(run, undefined);
      assert.equal(adapter.disconnects, 1);
    }
  });
}

test('a successful ZCode send cannot override a conflicting turn header on quit', async t => {
  const { f, adapter, stops, resumeOnQuit } = await timedOutZCode(t);
  const call = adapter.call;
  adapter.call = async (method, params) => {
    if (method !== 'turn/start') return call(method, params);
    const { threadId, commandId } = params;
    const turn = { id: 'running', status: 'inProgress', historyEpoch: 'log' };
    adapter.emit('notification', { method: 'turn/started', params: { threadId, turn } });
    adapter.emit('notification', { method: 'turn/commandUpdated', params: { threadId, turn: { ...turn, sourceCommandId: 'native-queue' } } });
    return { turn: { ...turn, sourceCommandId: commandId } };
  };
  const threadId = 'agent:zcode:thread:chat';
  await f.request('rpc', 'turn/start', { threadId, input: [] }, { resumeOnQuit });
  f.quit();
  assert.deepEqual(stops, []);
  assert.equal(adapter.disconnects, 1);
  assert.equal(f.request('preferences').activeRuns['access:local'][threadId].continuation, undefined);
});

test('a ZCode ownership correction during quit revokes the saved continuation', async t => {
  const { f, adapter, start } = await timedOutZCode(t);
  const emit = (method, threadId, sourceCommandId, status) => adapter.emit('notification', {
    method, params: { threadId, turn: { id: threadId, historyEpoch: 'log', sourceCommandId, status } }
  });
  for (const id of ['updated', 'terminal']) emit('turn/started', id, await start(id), 'inProgress');
  adapter.call = async method => { assert.equal(method, 'turn/interrupt'); return {}; };
  f.quit();
  const saved = id => f.request('preferences').activeRuns?.['access:local']?.['agent:zcode:thread:' + id]?.continuation;
  assert.ok(saved('updated'));
  emit('turn/commandUpdated', 'updated', 'native-queue');
  assert.equal(saved('updated'), undefined);
  assert.ok(saved('terminal'));
  for (const id of ['updated', 'terminal']) emit('turn/completed', id, 'native-queue', 'interrupted');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saved('updated'), undefined);
  assert.equal(saved('terminal'), undefined);
  assert.equal(adapter.disconnects, 1);
});

for (const order of ['before', 'after']) test('manual ZCode stop ' + order + ' interruption releases an unanswered quit request', async t => {
  const { f, adapter, start } = await timedOutZCode(t);
  const sourceCommandId = await start('chat');
  adapter.emit('notification', { method: 'turn/started', params: { threadId: 'chat', turn: { id: 'run', historyEpoch: 'log', sourceCommandId } } });
  const complete = () => adapter.emit('notification', { method: 'turn/completed', params: { threadId: 'chat', turn: { id: 'run', status: 'interrupted' } } });
  adapter.call = async (method, params) => {
    assert.equal(method, 'turn/interrupt');
    if (params.expectedRun) return new Promise(() => {});
    return {};
  };
  f.quit();
  if (order === 'after') complete();
  await f.request('rpc', 'turn/interrupt', { threadId: 'agent:zcode:thread:chat', turnId: 'agent:zcode:turn:run' });
  if (order === 'before') {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(adapter.disconnects, 0);
    complete();
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adapter.disconnects, 1);
  assert.equal(f.request('preferences').activeRuns, undefined);
});

test('quit waits for ZCode stop replies when interruption arrives first', async t => {
  const { f, adapter, start } = await timedOutZCode(t);
  const replies = new Map();
  for (const threadId of ['accepted', 'refused']) {
    const sourceCommandId = await start(threadId);
    adapter.emit('notification', { method: 'turn/started', params: { threadId, turn: { id: threadId, historyEpoch: 'log', sourceCommandId } } });
    replies.set(threadId, Promise.withResolvers());
  }
  adapter.call = (method, { threadId, turnId }) => {
    assert.equal(method, 'turn/interrupt');
    adapter.emit('notification', { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
    return replies.get(threadId).promise;
  };
  f.quit();
  replies.get('accepted').resolve({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adapter.disconnects, 0);
  replies.get('refused').resolve({ skipped: true });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adapter.disconnects, 1);
  const restarted = await fixture(t, undefined, ['codex', 'zcode'], f.request('preferences'));
  const result = await restarted.request('connect', { mode: 'local', localCwd: f.directory });
  assert.deepEqual(Array.from(result.continuations, run => run.threadId), ['agent:zcode:thread:accepted']);
});

for (const scenario of [
  'changed command', 'reset history', 'replacement execution', 'unknown execution owner', 'missing execution', 'missing execution ID',
  'matching owner', 'matching prompt', 'matching second execution', 'noop', 'stale', 'rejected'
]) {
  test('ZCode rechecks ownership before stopping on quit with ' + scenario, async t => {
    const { ZCodeConnection, threadId } = require('../zcode.cjs');
    const { f, adapter, start } = await timedOutZCode(t);
    const zcode = new ZCodeConnection(), stops = [];
    const cwd = fs.realpathSync(f.directory), nativeId = threadId(cwd, 'chat');
    const sourceCommandId = await start(nativeId);
    const header = { kind: 'turnHeader', rowId: 1, turnId: 1, state: 'running', sourceCommandId };
    const work = { foregroundExecutionId: 'original', sourceCommandId };
    const state = { sessionId: 'chat', seq: 1, logEpoch: 'log', rows: { window: [header] }, control: { phase: 'running', activeWorks: [work] } };
    const subscribed = Promise.withResolvers(), resume = Promise.withResolvers();
    const runtime = {
      cwd, reviews: new Map(),
      async subscribe() { subscribed.resolve(); await resume.promise; return { state }; },
      async command(session, type, payload) {
        stops.push([type, payload.expectedForegroundExecutionId]);
        if (['stale', 'rejected'].includes(scenario)) throw Object.assign(new Error(scenario), { nativeStatus: scenario });
        return { status: scenario === 'noop' ? 'noop' : 'accepted' };
      }
    };
    zcode.ready = true;
    zcode.target = async () => ({ cwd, sessionId: 'chat' });
    zcode.runtime = async () => runtime;
    zcode.on('notification', message => adapter.emit('notification', message));
    adapter.call = (method, params) => zcode.call(method, params);
    zcode.project(runtime, state, null);
    if (scenario === 'reset history') state.logEpoch = 'new-log';
    f.quit();
    await subscribed.promise;
    if (scenario === 'changed command') header.sourceCommandId = 'replacement';
    if (scenario === 'replacement execution') state.control.activeWorks = [{ foregroundExecutionId: 'other', sourceCommandId: 'replacement' }];
    if (scenario === 'unknown execution owner') state.control.activeWorks = [{ foregroundExecutionId: 'other' }];
    if (scenario === 'missing execution') state.control.activeWorks = [];
    if (scenario === 'missing execution ID') state.control.activeWorks = [{ sourceCommandId }];
    if (scenario === 'matching second execution') state.control.activeWorks.unshift({ foregroundExecutionId: 'other', sourceCommandId: 'other' });
    if (scenario === 'matching prompt') {
      delete header.sourceCommandId;
      state.rows.window.push({ kind: 'userInput', rowId: 2, turnId: 1, sourceCommandId, text: 'Ask' });
    }
    resume.resolve();
    await new Promise(resolve => setImmediate(resolve));
    const matching = scenario.startsWith('matching');
    const refused = ['noop', 'stale', 'rejected'].includes(scenario);
    assert.deepEqual(stops, matching || refused ? [['stop', 'original']] : []);
    const id = pool.agentId('zcode', 'thread', nativeId);
    assert.equal(Boolean(f.request('preferences').activeRuns?.['access:local']?.[id]?.continuation), matching);
    if (matching) adapter.emit('notification', { method: 'turn/completed', params: { threadId: nativeId, turn: { id: zcode.turns(nativeId, [header])[0].id, status: 'interrupted' } } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(adapter.disconnects, 1);
  });
}

test('quit waits for dispatched starts, interrupts late confirmations once and blocks native queue sends', async t => {
  const f = await fixture(t);
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const adapter = f.adapters.get('codex'), stops = [];
  let release;
  adapter.call = async (method, { threadId, turnId }) => {
    if (method === 'turn/start') {
      await new Promise(resolve => { release = resolve; });
      const turn = { id: 'late-turn', status: 'inProgress' };
      adapter.emit('notification', { method: 'turn/started', params: { threadId, turn } });
      return { turn: { ...turn, sourceCommandId: 'original', historyEpoch: 'log' } };
    }
    if (method === 'turn/interrupt') {
      stops.push(turnId);
      adapter.emit('notification', { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
    }
    return {};
  };
  const resumeOnQuit = { cwd: f.directory, sandbox: 'workspace-write' };
  const sent = f.request('rpc', 'turn/start', { threadId: 'late', input: [] }, { resumeOnQuit });
  await new Promise(resolve => setImmediate(resolve));
  f.quit();
  for (const method of ['queue/sendNow', 'queue/resume']) {
    await assert.rejects(f.request('rpc', method, { threadId: 'late' }), /application is closing/);
  }
  assert.equal(adapter.disconnects, 0);
  release();
  await sent;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(stops, ['late-turn']);
  assert.equal(adapter.disconnects, 1);
  assert.deepEqual(structuredClone(f.request('preferences').activeRuns['access:local'].late.continuation),
    { ...resumeOnQuit, sourceCommandId: 'original', historyEpoch: 'log' });
});

test('quit releases a pending history reservation without dispatching a late send', async t => {
  const f = await fixture(t);
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const adapter = f.adapters.get('codex'), calls = [];
  adapter.call = async (method, { threadId }) => {
    calls.push([method, threadId]);
    const turn = { id: 'running-turn', status: 'inProgress' };
    if (method === 'turn/start') adapter.emit('notification', { method: 'turn/started', params: { threadId, turn } });
    return { turn };
  };
  const start = threadId => f.request('rpc', 'turn/start', { threadId, input: [] }, { resumeOnQuit: { cwd: f.directory, sandbox: 'workspace-write' } });
  await start('running');
  const reservation = {}, released = [];
  let release;
  f.conversations.history.begin = () => new Promise(resolve => { release = resolve; });
  f.conversations.history.end = async (id, value) => released.push([id, value]);
  const late = start('late');
  f.quit();
  release(reservation);
  await assert.rejects(late, /application is closing/);
  adapter.emit('notification', { method: 'turn/completed', params: { threadId: 'running', turn: { id: 'running-turn', status: 'interrupted' } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(released, [['late', reservation]]);
  assert.deepEqual(calls, [['turn/start', 'running'], ['turn/interrupt', 'running']]);
});

for (const exit of ['quit', 'shutdown']) test(`clean ${exit} interrupts only running local sends and offers each continuation once`, async t => {
  const f = await fixture(t);
  const options = { mode: 'local', localCwd: f.directory };
  await f.request('connect', options);
  const adapter = f.adapters.get('codex'), stops = [];
  const complete = (threadId, status) => adapter.emit('notification', {
    method: 'turn/completed', params: { threadId, turn: { id: threadId + '-turn', status } }
  });
  adapter.call = async (method, { threadId, turnId }) => {
    if (method === 'turn/start') {
      const turn = { id: threadId + '-turn', status: 'inProgress' };
      adapter.emit('notification', { method: 'turn/started', params: { threadId, turn } });
      return { turn };
    }
    if (method === 'turn/interrupt') {
      stops.push(turnId);
      if (!['manual', 'stopping'].includes(threadId)) complete(threadId, threadId === 'race' ? 'completed' : 'interrupted');
      if (threadId === 'running') complete(threadId, 'interrupted');
    }
    return {};
  };
  const resumeOnQuit = { cwd: f.directory, sandbox: 'workspace-write', model: 'saved-model', effort: 'high' };
  for (const threadId of ['running', 'manual', 'done', 'race', 'workflow', 'stopping']) {
    await f.request('rpc', 'turn/start', { threadId, input: [{ type: 'text', text: 'private input' }] }, threadId === 'workflow' ? {} : { resumeOnQuit });
  }
  complete('done', 'completed');
  await f.request('rpc', 'turn/interrupt', { threadId: 'manual', turnId: 'manual-turn' });
  const saved = () => JSON.parse(fs.readFileSync(path.join(f.directory, 'preferences.json'), 'utf8'));
  assert.equal(saved().activeRuns['access:local'].running.continuation, undefined);
  if (exit === 'shutdown') {
    let prevented = false;
    f.powerMonitor.emit('shutdown', { preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
  } else f.quit();
  assert.deepEqual(stops, ['manual-turn', 'running-turn', 'race-turn', 'stopping-turn']);
  await f.request('rpc', 'turn/interrupt', { threadId: 'stopping', turnId: 'stopping-turn' });
  complete('stopping', 'interrupted');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adapter.disconnects, 1);
  assert.ok(!JSON.stringify(saved()).includes('private input'));
  const restarted = await fixture(t, undefined, ['codex'], saved());
  const result = await restarted.request('connect', options);
  assert.deepEqual(structuredClone(result.continuations), [{ machine: 'access:local', threadId: 'running', turnId: 'running-turn', provider: 'codex', continuation: resumeOnQuit }]);
  assert.equal(restarted.request('preferences').activeRuns, undefined);
  assert.equal((await restarted.request('connect', options)).continuations?.length || 0, 0);
});

test('accepted RPC run results are durable while early completions and shared servers cannot create restart false positives', async t => {
  const f = await fixture(t);
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const adapter = f.adapters.get('codex');
  const rpc = (phase, threadId, turnId, requestId) => adapter.emit('rpc', { phase, requestId, method: 'turn/start', threadId, ...(phase === 'finished' ? { result: { turn: { id: turnId, status: 'inProgress' } } } : {}) });
  rpc('started', 'accepted-chat', 'accepted-turn', 1); rpc('finished', 'accepted-chat', 'accepted-turn', 1);
  assert.equal(f.request('preferences').activeRuns['access:local']['accepted-chat'].turnId, 'accepted-turn');
  rpc('started', 'fast-chat', 'fast-turn', 2);
  adapter.emit('notification', { method: 'turn/completed', params: { threadId: 'fast-chat', turn: { id: 'fast-turn', status: 'completed' } } });
  rpc('finished', 'fast-chat', 'fast-turn', 2);
  adapter.emit('notification', { method: 'turn/started', params: { threadId: 'fast-chat', turn: { id: 'fast-turn' } } });
  assert.equal(f.request('preferences').activeRuns['access:local']['fast-chat'], undefined);
  assert.equal(adapter.disconnects, 0);
  const shared = await fixture(t);
  await shared.request('connect', { mode: 'ssh', host: 'fixture-shared-host', sharedServer: true });
  shared.adapters.get('codex').emit('notification', { method: 'turn/started', params: { threadId: 'surviving-chat', turn: { id: 'surviving-turn' } } });
  assert.equal(shared.request('preferences').activeRuns, undefined);
});

test('explicit edits repair context before reverting and leave history intact if repair fails', async t => {
  const f = await fixture(t);
  f.conversations.tick = async () => {};
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const shared = f.conversations.shared, history = f.conversations.history, calls = [];
  Object.defineProperty(shared, 'enabled', { value: true });
  shared.lock = async () => 'edit-token';
  shared.verify = async token => { assert.equal(token, 'edit-token'); calls.push('lock'); };
  history.verify = async () => {};
  history.repairReasoning = async id => { assert.equal(id, 'edited-chat'); calls.push('repair'); };
  f.conversations.catalog = () => null;
  f.conversations.threadBinding = () => null;
  f.adapters.get('codex').call = async method => { calls.push(method); return {}; };
  await f.request('edit-lock', 'edited-chat');
  await f.request('rpc', 'thread/revert', { threadId: 'edited-chat', beforeTurnId: 'old-turn' }, { repairReasoning: true });
  assert.deepEqual(calls, ['lock', 'repair', 'lock', 'thread/revert']);
  calls.length = 0;
  history.repairReasoning = async () => { throw new Error('Repair could not be saved'); };
  await assert.rejects(f.request('rpc', 'thread/revert', { threadId: 'edited-chat', beforeTurnId: 'old-turn' }, { repairReasoning: true }), /Repair could not be saved/);
  assert.deepEqual(calls, ['lock']);
});

test('recovery IPC forwards exact Stop identity and operation type, cancels only through the history server and retries metadata without inference', async t => {
  const f = await fixture(t);
  f.conversations.tick = async () => {};
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const calls = [], history = f.conversations.history;
  Object.defineProperty(f.conversations.shared, 'enabled', { value: true });
  Object.defineProperty(history, 'enabled', { value: true });
  history.verify = async (...args) => { calls.push({ method: 'verify', args }); };
  history.begin = async (...args) => { calls.push({ method: 'begin', args }); return { id: args[0] }; };
  history.started = async () => {};
  history.cancelRequest = async id => { calls.push({ method: 'cancel', id }); };
  f.conversations.threadBinding = () => null; f.conversations.catalog = () => null;
  f.conversations.status = () => ({ ownership: [] });
  f.adapters.get('codex').call = async (method, params) => { calls.push({ method, params }); return method === 'turn/interrupt' ? {} : { turn: { id: 'accepted-turn', status: 'completed' } }; };
  for (const method of ['turn/start', 'review/start', 'thread/compact/start']) await f.request('rpc', method, { threadId: 'owned-chat', ...(method === 'review/start' ? { delivery: 'inline' } : {}) }, { repairReasoning: true });
  assert.deepEqual(calls.filter(call => call.method === 'begin').map(call => structuredClone(call.args)), [['owned-chat', 'turn/start', { repairReasoning: true, allowOffline: true }], ['owned-chat', 'review/start', { repairReasoning: false, delivery: 'inline' }], ['owned-chat', 'thread/compact/start', { repairReasoning: false }]]);
  await f.request('rpc', 'review/start', { threadId: 'owned-chat', delivery: 'detached' });
  assert.deepEqual(structuredClone(calls.filter(call => call.method === 'begin').at(-1).args), ['owned-chat', 'review/start', { repairReasoning: false, delivery: 'detached' }]);
  await f.request('rpc', 'turn/start', { threadId: 'owned-chat' });
  await f.request('rpc', 'turn/start', { threadId: 'owned-chat' }, { repairReasoning: false });
  assert.deepEqual(calls.filter(call => call.method === 'begin').slice(-2).map(call => structuredClone(call.args)), [['owned-chat', 'turn/start', { repairReasoning: false, allowOffline: true }], ['owned-chat', 'turn/start', { repairReasoning: false, allowOffline: true }]]);
  await f.request('rpc', 'turn/interrupt', { threadId: 'owned-chat', turnId: 'exact-current-turn' });
  assert.deepEqual(calls.find(call => call.method === 'verify').args, ['owned-chat', true, 'exact-current-turn']);
  await f.request('rpc', 'turn/steer', { threadId: 'owned-chat', expectedTurnId: 'exact-current-turn' });
  assert.deepEqual(structuredClone(calls.filter(call => call.method === 'verify').at(-1).args), ['owned-chat', false, undefined, { allowOffline: true }]);
  const beforeCancel = calls.length;
  await f.request('cancel-conversation-request', 'owned-chat');
  assert.deepEqual(calls.slice(beforeCancel), [{ method: 'cancel', id: 'owned-chat' }]);
  f.connection.disconnect();
  await f.request('cancel-conversation-request', 'owned-chat');
  assert.deepEqual(calls.at(-1), { method: 'cancel', id: 'owned-chat' }, 'server-only cancellation must remain available without a native agent');
  history.cancelRequest = async () => { throw new Error('Only the requester can cancel'); };
  await assert.rejects(f.request('cancel-conversation-request', 'owned-chat'), /Only the requester/);
  await assert.rejects(f.request('cancel-conversation-request', ''), /Select a local Codex/);
  let retried;
  f.conversations.sync.retry = key => { retried = key; return []; };
  const key = JSON.stringify(['note', 'access:local', 'owned-chat']);
  assert.deepEqual(f.request('retry-conversation-sync', key), []); assert.equal(retried, key);
  assert.throws(() => f.request('retry-conversation-sync', '["note"]'), /Invalid sync item/);
});

test('local-only autosaves return a revision without writing a sync journal', async t => {
  const f = await fixture(t);
  const { drafts, sync } = f.conversations;
  assert.equal(sync.canCapture(), false);
  const journal = t.mock.method(drafts, 'prepareCapture', () => { throw new Error('Journal unavailable'); });
  const target = { machine: 'access:local', kind: 'composer', cwd: f.directory, threadId: 'local-only' };
  const result = await f.request('autosave-draft', target, { text: 'Local' }, { text: null }, 'a'.repeat(36));
  assert.equal(result.value, true);
  assert.equal(drafts.read(target).text, 'Local');
  assert.equal(result.revision, drafts.read(target).revision);
  assert.equal(journal.mock.callCount(), 0);
});

test('a pending draft capture blocks switching sync destinations until recovery', async t => {
  const f = await fixture(t);
  const { shared, sync } = f.conversations;
  sync.load();
  sync.save();
  const options = shared.settings(), next = { ...options, folder: '/other-sync', enabled: false };
  const failure = t.mock.method(f.conversations, 'captureDraft', () => { throw new Error('Outbox unavailable'); });
  const target = { machine: 'access:local', kind: 'composer', cwd: f.directory, threadId: 'pending' };
  assert.equal(f.send('save-draft', target, { text: 'Local' }).value, true);
  assert.equal(sync.pending(), false);
  await assert.rejects(f.request('save-schedule-sharing', next), /Finish syncing/);
  assert.equal(shared.settings().folder, options.folder);
  failure.mock.restore();
  assert.ifError(f.send('clear-draft', target).error);
  assert.equal((await f.request('save-schedule-sharing', next)).folder, next.folder);
});

test('saved edit draft recovery is scoped to the selected machine and conversation', async t => {
  const f = await fixture(t);
  f.conversations.tick = async () => {};
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const target = { machine: 'access:local', kind: 'edit-message', cwd: f.directory, threadId: 'recover-chat', itemId: 'removed-message' };
  for (const [draft, text] of [
    [target, 'Retained edit text'],
    [{ ...target, threadId: 'other-chat' }, 'Different conversation'],
    [{ ...target, machine: 'access:other-host:22' }, 'Different computer'],
    [{ ...target, kind: 'composer', itemId: null }, 'Existing composer draft']
  ]) assert.equal(f.send('save-draft', draft, { text }).error, undefined);
  const edits = await f.request('edit-drafts', target.threadId);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].text, 'Retained edit text');
  assert.equal(typeof edits[0].updatedAt, 'number');
  assert.equal(f.send('last-draft', target.machine).value.draft.text, 'Existing composer draft');
  await assert.rejects(async () => f.request('edit-drafts', ''), /Invalid conversation/);
});

test('atomic provider edits require the editor lock and route only to the owning provider', async t => {
  const f = await fixture(t, undefined, ['codex', 'sample']);
  f.conversations.tick = async () => {};
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const threadId = pool.agentId('sample', 'thread', 'native-edit-chat');
  const params = {
    threadId,
    beforeTurnId: pool.agentId('sample', 'turn', 'before-edit'),
    itemId: pool.agentId('sample', 'item', 'editable-query'),
    input: [{ type: 'text', text: 'Revised query' }]
  };
  const calls = [];
  f.adapters.get('sample').call = async (method, native) => {
    calls.push(method);
    assert.equal(native.threadId, 'native-edit-chat');
    assert.equal(native.beforeTurnId, 'before-edit');
    assert.equal(native.itemId, 'editable-query');
    return { thread: { id: native.threadId }, turn: { id: 'replacement-turn', status: 'inProgress' } };
  };
  await assert.rejects(f.request('rpc', 'thread/edit', params), /Reopen the message editor/);
  const lock = await f.request('edit-lock', threadId);
  const result = await f.request('rpc', 'thread/edit', params);
  await f.request('edit-lock', threadId, lock);
  await assert.rejects(f.request('rpc', 'thread/edit', params), /Reopen the message editor/);
  assert.deepEqual(calls, ['thread/edit']);
  assert.equal(result.thread.id, threadId);
  assert.equal(result.turn.id, pool.agentId('sample', 'turn', 'replacement-turn'));
});

test('providers without native archive support use a durable app archive and keep native history', async t => {
  const f = await fixture(t, undefined, ['codex', 'sample']);
  f.conversations.tick = async () => {};
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const native = { id: 'app-archive', name: 'Archive this provider chat', status: { type: 'idle' } };
  const id = pool.agentId('sample', 'thread', native.id), calls = [];
  let queuedMessageCount = 0;
  f.connection.registry.sample.methods = f.connection.registry.sample.methods.filter(method => method !== 'thread/archive');
  f.adapters.get('sample').call = async method => {
    calls.push(method);
    if (method === 'thread/read') return { thread: native, queuedMessageCount };
    if (method === 'thread/list') return { data: [native], nextCursor: null };
    throw new Error('App archiving must not call the native ' + method);
  };
  await f.request('rpc', 'thread/archive', { threadId: id });
  assert.deepEqual(calls, ['thread/read']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.directory, 'preferences.json'))).archivedThreads['access:local'], [id]);
  assert.deepEqual((await f.request('rpc', 'thread/list', { provider: 'sample' })).data, []);
  native.id = 'running-chat'; native.status.type = 'active';
  await assert.rejects(f.request('rpc', 'thread/archive', { threadId: pool.agentId('sample', 'thread', native.id) }), /Stop the running/);
  native.id = 'queued-chat'; native.status.type = 'idle'; queuedMessageCount = 1;
  const queuedId = pool.agentId('sample', 'thread', native.id);
  f.request('set-pin', queuedId, true);
  await assert.rejects(f.request('rpc', 'thread/archive', { threadId: queuedId }), /Send or remove queued messages/);
  assert.ok(f.request('pins').includes(queuedId));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.directory, 'preferences.json'))).archivedThreads['access:local'], [id]);

  queuedMessageCount = 0;
  const { shared } = f.conversations;
  Object.defineProperty(shared, 'enabled', { value: true });
  shared.summaries = () => [];
  let releaseRefresh;
  shared.refresh = () => new Promise(resolve => { releaseRefresh = resolve; });
  const pending = f.request('rpc', 'thread/archive', { threadId: queuedId });
  await new Promise(resolve => setImmediate(resolve));
  native.status.type = 'active'; releaseRefresh();
  await assert.rejects(pending, /Stop the running/);
  assert.ok(f.request('pins').includes(queuedId));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.directory, 'preferences.json'))).archivedThreads['access:local'], [id]);
  const stale = f.request('rpc', 'thread/archive', { threadId: queuedId });
  await new Promise(resolve => setImmediate(resolve));
  const beforeStale = calls.length;
  f.connection.session = {}; releaseRefresh();
  await assert.rejects(stale, /Conversation connection changed/);
  assert.equal(calls.length, beforeStale);
});

for (const known of [true, false]) test(`a move with sync off resumes in a ${known ? 'known' : 'newly listed'} project after re-enabling sync`, async t => {
  const f = await fixture(t);
  f.conversations.tick = async () => {};
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const { shared, sync } = f.conversations, machine = 'access:local', id = 'moved-chat';
  f.conversations.history.verify = async () => {};
  sync.soon = () => {};
  sync.load();
  const root = path.join(f.directory, 'new');
  for (const [project, folder] of [['old', f.directory], ['new', root]]) {
    if (!known && project === 'new') continue;
    sync.state.bindings[JSON.stringify([machine, project])] = { id: project, nativeId: project, root: folder, provider: 'codex' };
  }
  sync.state.entries[stateKey('thread', machine, id)] = { kind: 'thread', machine, id, value: { id, project: 'old', provider: 'codex' }, revision: 1 };
  sync.save();
  let resumed;
  f.adapters.get('codex').call = async (method, params) => {
    if (method === 'project/list') return { data: [{ id: 'new', name: 'New', roots: [{ path: root }] }], nextCursor: null };
    if (method === 'thread/resume') resumed = params;
    return {};
  };
  assert.equal(shared.enabled, false);
  await f.request('rpc', 'project/list', {});
  assert.equal(sync.state.pending.length, 0);
  await f.request('rpc', 'thread/metadata/update', { threadId: id, projectId: 'new' });
  shared.state.options.enabled = true;
  await f.request('rpc', 'thread/resume', { threadId: id, cwd: f.directory });
  assert.equal(resumed.cwd, root);
  assert.deepEqual([...resumed.runtimeWorkspaceRoots], [root]);
});

test('shared list RPC honors combined cursors for native and unmapped project conversations', async t => {
  const f = await fixture(t);
  f.conversations.tick = async () => {};
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const { shared, sync } = f.conversations, machine = 'access:local';
  Object.defineProperty(shared, 'enabled', { value: true });
  sync.load();
  const rows = Array.from({ length: 5 }, (_, index) => {
    const id = `chat-${index}`, value = { id, name: id, preview: '', createdAt: 100 - index, updatedAt: 100 - index, provider: 'codex', project: null };
    sync.state.entries[stateKey('thread', machine, id)] = { kind: 'thread', machine, id, value, revision: 1 };
    return { ...value, projectId: null, cwd: f.directory, status: { type: 'idle' } };
  });
  const unmapped = 'unmapped-project';
  sync.state.entries[stateKey('project', machine, unmapped)] = { kind: 'project', machine, id: unmapped, value: { name: 'Unmapped project', provider: 'codex' }, revision: 1 };
  for (let index = 0; index < 3; index++) {
    const id = `unmapped-chat-${index}`, value = { id, name: id, preview: '', createdAt: 100 - index, updatedAt: 100 - index, provider: 'codex', project: unmapped };
    sync.state.entries[stateKey('thread', machine, id)] = { kind: 'thread', machine, id, value, revision: 1 };
  }
  let nativeCalls = 0;
  f.adapters.get('codex').call = async (method, params) => {
    assert.equal(method, 'thread/list'); nativeCalls++;
    const offset = Number(params.cursor || 0), end = offset + params.limit;
    return { data: rows.slice(offset, end), nextCursor: end < rows.length ? String(end) : null };
  };
  const query = { projectId: null, limit: 2, sortKey: 'updated_at' };
  const first = await f.request('rpc', 'thread/list', query);
  const second = await f.request('rpc', 'thread/list', { ...query, cursor: first.nextCursor });
  assert.deepEqual(first.data.map(thread => thread.id), ['chat-0', 'chat-1']);
  assert.deepEqual(second.data.map(thread => thread.id), ['chat-2', 'chat-3']);
  assert.equal(nativeCalls, 2); assert.ok(second.data.every(thread => thread.status.type === 'idle'));
  const projectQuery = { ...query, projectId: `sync-project:${unmapped}` };
  const unknownFirst = await f.request('rpc', 'thread/list', projectQuery);
  const unknownSecond = await f.request('rpc', 'thread/list', { ...projectQuery, cursor: unknownFirst.nextCursor });
  assert.deepEqual(unknownFirst.data.map(thread => thread.id), ['unmapped-chat-0', 'unmapped-chat-1']);
  assert.deepEqual(unknownSecond.data.map(thread => thread.id), ['unmapped-chat-2']);
  assert.ok(unknownFirst.data.every(thread => thread.needsFolder && thread.catalogOnly));
  assert.equal(unknownSecond.nextCursor, null); assert.equal(nativeCalls, 2);
  f.adapters.get('codex').call = async () => {
    throw Object.assign(new Error('Conversation list expired. Refresh the list.'), { code: 'CONVERSATION_LIST_EXPIRED' });
  };
  await assert.rejects(f.request('rpc', 'thread/list', query), { code: 'CONVERSATION_LIST_EXPIRED' });
});

test('archiving a missing local chat saves its shared tombstone without loading history or hiding native permission failures', async t => {
  const f = await fixture(t);
  f.conversations.tick = async () => {};
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const { history, shared, sync } = f.conversations, calls = [], captured = [];
  Object.defineProperty(shared, 'enabled', { value: true });
  Object.defineProperty(history, 'enabled', { value: true });
  shared.refresh = async () => {}; shared.summaries = () => [];
  history.verify = async (id, stop, turn, options) => { assert.equal(options?.loadHistory, false); calls.push(id); };
  sync.capture = (...args) => captured.push(args);
  f.adapters.get('codex').call = async method => { assert.equal(method, 'thread/archive'); throw new Error('thread not loaded: empty-chat'); };
  await f.request('rpc', 'thread/archive', { threadId: 'empty-chat' });
  assert.deepEqual(calls, ['empty-chat']);
  assert.deepEqual(captured, [['thread', 'access:local', 'empty-chat', null]]);
  captured.length = 0;
  f.adapters.get('codex').call = async () => { throw new Error('Permission denied'); };
  await assert.rejects(f.request('rpc', 'thread/archive', { threadId: 'protected-chat' }), /Permission denied/);
  assert.equal(captured.length, 0);
  f.adapters.get('codex').call = async () => { throw new Error('thread not loaded: empty-chat'); };
  sync.capture = () => { throw new Error('Disk full'); };
  await assert.rejects(f.request('rpc', 'thread/archive', { threadId: 'empty-chat' }), /Disk full/);
});

test('native errors and restored failed turns record repair hints without starting or resending tasks', async t => {
  const f = await fixture(t, undefined, ['codex', 'sample']);
  f.conversations.tick = async () => {};
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const hints = [], calls = [], history = f.conversations.history;
  history.observeError = (id, error) => hints.push({ id, error });
  const error = { message: 'native encrypted reasoning error' };
  f.adapters.get('codex').emit('notification', { method: 'error', params: { threadId: 'native-chat', error } });
  f.adapters.get('codex').emit('notification', { method: 'turn/completed', params: { threadId: 'failed-chat', turn: { id: 'failed', status: 'failed', error } } });
  f.adapters.get('codex').emit('notification', { method: 'turn/completed', params: { threadId: 'healthy-chat', turn: { id: 'healthy', status: 'completed', error } } });
  f.adapters.get('sample').emit('notification', { method: 'error', params: { threadId: 'sample-chat', error } });
  f.adapters.get('codex').call = async (method, params) => { calls.push({ method, params }); return { data: [{ id: 'failed', status: 'failed', error }, { id: 'completed', status: 'completed', error }], nextCursor: null }; };
  await f.request('rpc', 'thread/turns/list', { threadId: 'restored-chat', limit: 25 });
  assert.deepEqual(hints.map(hint => hint.id), ['native-chat', 'failed-chat', 'restored-chat']);
  assert.ok(hints.every(hint => hint.error === error));
  assert.deepEqual(calls.map(call => call.method), ['thread/turns/list']);
});

test('startup reports a broken machine list while keeping the primary session available', async t => {
  const f = await fixture(t, undefined, undefined, undefined, directory => {
    fs.writeFileSync(path.join(directory, 'machines.json'), '{');
  });
  assert.equal(f.menuErrors.length, 1);
  assert.match(f.menuErrors[0].message, /machines.json/);
  assert.equal(f.request('settings').machineProfiles[0].id, 'primary');
});

test('machine sessions isolate identical chat IDs, protect running turns and cleanly remove and re-add a server', async t => {
  const f = await fixture(t);
  await f.request('connect', { mode: 'local', localCwd: f.directory });
  const local = f.adapters.get('codex');
  const options = { mode: 'ssh', host: 'user@fixture-host', cwd: '/remote' };
  const add = () => f.request('update-machine', { action: 'add', name: 'Server', options });
  const [, server] = await add();
  const remote = (method, ...args) => f.request(server.id + ':' + method, ...args);
  await remote('connect', options);
  const ssh = f.adapters.get('codex');
  assert.notEqual(ssh, local);
  assert.equal(local.disconnects, 0);
  assert.equal(remote('settings').machine, 'access:user@fixture-host:22');
  assert.equal(f.request('settings').machine, 'access:local');
  await assert.rejects(remote('connect', { mode: 'local' }), /already in the list/);
  const params = { threadId: 'same-chat', turn: { id: 'turn', status: 'inProgress' } };
  for (const agent of [local, ssh]) agent.emit('notification', { method: 'turn/started', params });
  const remove = () => f.request('update-machine', { action: 'remove', id: server.id });
  assert.throws(remove, /running tasks/);
  ssh.emit('notification', { method: 'turn/completed', params: { ...params, turn: { id: 'turn', status: 'completed' } } });
  assert.equal(remove().length, 1);
  assert.equal(ssh.ready, false);
  assert.equal(local.ready, true);
  assert.equal((await add())[1].id, server.id);
  assert.equal(remote('settings').host, options.host);
  assert.equal(local.disconnects, 0);
});

test('broken secondary stores stay removable without blocking startup or leaking handlers on retry', async t => {
  const { MachineProfiles } = require('../machine-profiles.cjs');
  const files = ['schedules.json', 'shared-schedules.json', 'preferences.json'];
  const broken = [];
  const f = await fixture(t, undefined, undefined, undefined, directory => {
    const store = new MachineProfiles(directory);
    for (const file of files) {
      const options = { mode: 'ssh', host: 'server' + broken.length };
      const { id } = store.update({ action: 'add', options, autoConnect: false }).at(-1);
      const location = path.join(store.directory(id), file);
      fs.writeFileSync(location, '{');
      broken.push({ id, location, options });
    }
  });
  assert.equal(f.request('settings').machine, 'access:local');
  assert.equal(f.request('settings').machineProfiles.filter(item => item.error).length, files.length);
  for (const { id, location, options } of broken) {
    f.request('update-machine', { action: 'remove', id });
    const connection = path.join(path.dirname(location), 'connection.json');
    const before = JSON.parse(fs.readFileSync(connection));
    const add = () => f.request('update-machine', { action: 'add', options: { ...options, cwd: '/different' } });
    await assert.rejects(add, /JSON/);
    assert.deepEqual(JSON.parse(fs.readFileSync(connection)), before);
    assert.equal(f.request('settings').machineProfiles.some(item => item.id === id), false);
    fs.unlinkSync(location);
    assert.equal((await add()).at(-1).id, id);
    assert.equal(f.request(id + ':settings').host, options.host);
  }
});

test('re-adding a server after changing its profile to another host restores the original work once', async t => {
  const f = await fixture(t);
  const options = { mode: 'ssh', host: 'studio', cwd: '/project' };
  const add = async () => (await f.request('update-machine', { action: 'add', options })).at(-1).id;
  const first = await add();
  const { options: { machine } } = await f.request(first + ':connect', options);
  const thread = { id: 'chat', cwd: options.cwd };
  const message = { machine, thread, text: 'queued', images: [], input: [{ type: 'text', text: 'queued' }], access: { sandbox: 'read-only', approvalPolicy: 'on-request' } };
  const target = { machine, kind: 'composer', threadId: thread.id, cwd: thread.cwd };
  assert.equal(f.send(first + ':save-draft', target, { text: 'Studio draft' }).error, undefined);
  f.request(first + ':save-queue', { machine, key: machine + ':' + thread.id, thread, messages: [message] });
  const task = f.request(first + ':schedule-message', { ...message, mode: 'default', turnSettings: { threadId: thread.id } }, 1);

  await f.request(first + ':connect', { ...options, host: 'office' });
  const studio = await add();
  assert.equal(f.request(first + ':settings').host, 'office');
  assert.equal(f.send(studio + ':last-draft', machine).value?.draft?.text, 'Studio draft');
  assert.deepEqual(f.request(studio + ':queues').map(queue => queue.messages), [[message]]);
  assert.deepEqual(f.request(studio + ':scheduled-tasks').map(item => item.id), [task.id]);
  assert.equal(f.send(first + ':last-draft', machine).value, null);
  assert.equal(f.request(first + ':queues').length, 0);
  assert.equal(f.request(first + ':scheduled-tasks').length, 0);
});

test('a previously used endpoint keeps its drafts, pins, markers, queues and a single scheduled delivery', async t => {
  const { DraftStore } = require('../drafts.cjs');
  const { PinStore } = require('../pins.cjs');
  const { QueueStore } = require('../queues.cjs');
  const { ScheduleStore } = require('../scheduler.cjs');
  const options = { mode: 'ssh', host: 'studio', port: 22, cwd: '/project' };
  const machine = providers.connectionKey(options);
  const f = await fixture(t, undefined, undefined, {
    theme: 'dark', startupProjects: { [machine]: 'project' },
    conversationStates: { [machine]: { unread: ['chat'], completions: {} } },
    conversationNotes: { [machine]: { chat: 'Remote note' }, 'access:local': { chat: 'Private' } }
  });
  const drafts = new DraftStore(path.join(f.directory, 'drafts'));
  const target = { machine, kind: 'composer', threadId: 'chat', cwd: '/project' };
  drafts.save({ ...target, machine: 'access:local' }, { text: 'Local' });
  const pending = { ...target, threadId: 'pending' };
  drafts.save(pending, { text: 'Pending' });
  drafts.hold(pending, 'turn');
  drafts.save(target, { text: 'Remote' });
  new PinStore(path.join(f.directory, 'pins.json')).set(options, 'chat', true);
  const thread = { id: 'chat', cwd: '/project' };
  const message = { machine, thread, text: 'queued', images: [], input: [], access: { sandbox: 'read-only', approvalPolicy: 'on-request' } };
  const queues = new QueueStore(path.join(f.directory, 'queues'));
  queues.save({ machine, key: machine + ':chat', thread, messages: [message] });
  f.conversations.shared.store.save([{ machine, id: 'legacy', threadId: 'due', prompt: 'send once', runAt: new Date(0).toISOString(), status: 'pending' }]);
  const brokenDraft = drafts.folder({ ...target, machine: 'access:local', threadId: 'broken' });
  const brokenQueue = queues.file('access:local:broken');
  fs.mkdirSync(brokenDraft);
  fs.writeFileSync(path.join(brokenDraft, 'draft.json'), '{');
  fs.writeFileSync(brokenQueue, '{');
  const add = async () => (await f.request('update-machine', { action: 'add', options })).at(-1);
  const blockedWrite = path.join(f.directory, 'machine-storage.json.tmp');
  fs.mkdirSync(blockedWrite);
  await assert.rejects(add, /EISDIR/);
  assert.equal(drafts.last(machine).draft.text, 'Remote');
  assert.equal(drafts.pendingTurns(pending)[0].turnId, 'turn');
  assert.equal(queues.hasMessages(machine + ':chat'), true);
  assert.equal(f.request('queues')[0].messages[0].text, 'queued');
  assert.deepEqual(f.request('scheduled-tasks').map(task => task.id), ['legacy']);
  assert.equal(new ScheduleStore(path.join(f.directory, 'schedules.json')).tasks.length, 1);
  fs.rmdirSync(blockedWrite);
  const { id } = await add();
  assert.equal(fs.readFileSync(path.join(brokenDraft, 'draft.json'), 'utf8'), '{');
  assert.equal(fs.readFileSync(brokenQueue, 'utf8'), '{');
  const remote = method => f.request(id + ':' + method);
  const saved = await remote('preferences');
  assert.deepEqual(saved.conversationNotes, { [machine]: { chat: 'Remote note' } });
  assert.deepEqual(saved.conversationStates[machine].unread, ['chat']);
  assert.equal(saved.startupProjects[machine], 'project');
  assert.deepEqual(remote('pins'), ['chat']);
  assert.equal(remote('queues')[0].messages[0].text, 'queued');
  assert.equal(f.send(id + ':last-draft', machine).value.draft.text, 'Remote');
  assert.equal(f.send(id + ':read-draft', pending, 'with-pending').value.turns[0].turnId, 'turn');
  assert.equal(drafts.last('access:local').draft.text, 'Local');
  assert.equal(f.request('scheduled-tasks').length, 0);
  assert.equal(new ScheduleStore(path.join(f.directory, 'schedules.json')).tasks.length, 0);
  assert.equal(remote('scheduled-tasks').length, 1);
  await f.request(id + ':connect', options);
  let sent = 0;
  f.adapters.get('codex').call = async method => {
    if (method === 'turn/start') { sent++; return { turn: { id: 'sent' } }; }
    return { thread: { id: 'due', status: { type: 'idle' } } };
  };
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent, 1);
  f.request('update-machine', { action: 'remove', id });
  assert.equal((await add()).id, id);
  assert.deepEqual(remote('scheduled-tasks').map(task => task.status), ['sent']);
});

test('secondary preferences from the first machine setup recover missing startup projects', async t => {
  const { MachineProfiles } = require('../machine-profiles.cjs');
  let id;
  const f = await fixture(t, undefined, undefined, undefined, directory => {
    const store = new MachineProfiles(directory);
    id = store.update({ action: 'add', options: { mode: 'ssh', host: 'studio' } }).at(-1).id;
    fs.writeFileSync(path.join(store.directory(id), 'preferences.json'), JSON.stringify({ theme: 'dark', completionSound: false }));
  });
  const saved = await f.request(id + ':preferences');
  assert.deepEqual(saved.startupProjects, {});
  assert.equal(saved.theme, 'dark');
  assert.equal(saved.completionSound, false);
});

test('transferring a server warns before leaving shared schedules behind and honours cancellation', async t => {
  const f = await fixture(t);
  const options = { mode: 'ssh', host: 'studio', port: 22 };
  const shared = f.conversations.shared;
  shared.state.server = shared.key;
  shared.state.tasks = [{ id: 'due', machine: providers.connectionKey(options), status: 'pending' }];
  const add = () => f.request('update-machine', { action: 'add', options });
  const warnings = [];
  f.dialog.showMessageBox = async (_, warning) => {
    warnings.push(warning);
    return { response: warnings.length === 1 ? 0 : 1 };
  };
  await assert.rejects(add, /cancelled/);
  assert.equal(f.request('settings').machineProfiles.length, 1);
  assert.equal(warnings[0].defaultId, 0);
  assert.match(warnings[0].detail, /enable Sync/);
  const [, { id }] = await add();
  assert.equal(warnings.length, 2);
  assert.equal(f.request(id + ':scheduled-tasks').length, 0);
  assert.equal(f.request('scheduled-tasks')[0].id, 'due');
});
