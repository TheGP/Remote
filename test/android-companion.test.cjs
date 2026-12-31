const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { once, EventEmitter } = require('node:events');
const { createInterface } = require('node:readline');
const { randomUUID } = require('node:crypto');
const { createCompanion, readConfig, recoverRunner } = require('../android/companion/server.cjs');
const { SharedScheduleDatabase } = require('../shared-schedules-host.cjs');
const { stateKey } = require('../sync-state.cjs');

async function fixture(t, dispatchSchedules = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-mobile-'));
  const configPath = path.join(dir, 'config.json');
  const workspace = '/tmp/mobile-fixture';
  fs.writeFileSync(configPath, JSON.stringify({ desktopHost: 'tester@fixture', workspace, database: path.join(dir, 'sync.sqlite'), dispatchSchedules }));
  const config = readConfig(configPath, path.join(dir, 'm.sock'));
  const thread = { id: 'chat', cwd: workspace, createdAt: 1, status: { type: 'idle' } };
  let archived = false;
  const turns = [];
  const calls = [];
  const connections = [];
  class Agent extends EventEmitter {
    async connect() { this.ready = true; this.session = {}; }
    disconnect() { this.ready = false; }
    async call(method, params) {
      calls.push([method, params]);
      if (method === 'thread/list') return { data: archived === Boolean(params.archived) ? [thread] : [], nextCursor: null };
      if (method === 'thread/fork') return { thread: { ...thread, id: 'copy' } };
      if (method === 'thread/archive') { archived = true; return {}; }
      if (method === 'thread/unarchive') { archived = false; return { thread }; }
      if (method === 'thread/read') return { thread: { ...thread, path: archived ? '/archived_sessions/chat.jsonl' : '/sessions/chat.jsonl' } };
      if (method === 'thread/resume') return { thread };
      if (method === 'thread/revert') return { thread };
      if (method === 'account/rateLimits/read') return { rateLimitResetCredits: { availableCount: 1, credits: [
        { id: 'valid', status: 'available' }, { id: 'expired', status: 'available', expiresAt: 1 }
      ] } };
      if (method === 'account/rateLimitResetCredit/consume') return { outcome: 'reset' };
      if (method === 'turn/start') {
        const turn = { id: randomUUID(), status: 'completed', items: [] };
        turns.push(turn);
        this.emit('notification', { method: 'turn/completed', params: { threadId: thread.id, turn } });
        return { turn };
      }
      throw new Error('Unexpected fixture agent call.');
    }
    async respond(id, value) { this.answer = { id, value }; }
  }
  const makeConnection = () => {
    const connection = new Agent();
    connections.push(connection);
    return connection;
  };
  let companion = createCompanion(config, makeConnection, message => assert.fail(message));
  const clients = new Set();
  const stop = async () => {
    for (const client of clients) client.destroy();
    clients.clear();
    await companion?.close();
    companion = null;
  };
  const restart = async (log = message => assert.fail(message)) => {
    companion = createCompanion(config, makeConnection, log);
    await companion.start();
  };
  t.after(async () => {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await companion.start();
  const connect = async () => {
    const socket = net.createConnection(config.socket);
    clients.add(socket);
    await once(socket, 'connect');
    const lines = createInterface({ input: socket });
    const events = new EventEmitter();
    const pending = new Map();
    let sequence = 0;
    lines.on('line', line => {
      const value = JSON.parse(line);
      if (value.notification) { events.emit('notification', value.notification); return; }
      const call = pending.get(value.id);
      pending.delete(value.id);
      if (value.error) call.reject(Object.assign(new Error(value.error), { requestNotSent: value.requestNotSent })); else call.resolve(value.result);
    });
    const rpc = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      socket.write(JSON.stringify({ id, method, params }) + '\n');
    });
    return { rpc, events, socket };
  };
  return { config, companion, connect, stop, restart, thread, calls, turns, connections };
}

test('mobile clients use the desktop profile for chat, pins, and shortcut revisions', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const first = await f.connect();
  const second = await f.connect();
  await assert.rejects(first.rpc('rpc', { method: 'thread/list', params: {} }), /Connect/);
  const hello = await first.rpc('initialize', { protocol: 1 });
  assert.equal(hello.machine, 'access:tester@fixture:22');
  assert.equal(hello.pid, undefined);
  const setup = await second.rpc('initialize', { protocol: 1, setupCheck: true });
  assert.equal(setup.pid, process.pid);
  assert.equal((await first.rpc('rpc', { method: 'thread/list', params: {} })).data[0].id, f.thread.id);
  await assert.rejects(first.rpc('rpc', { method: 'command/exec', params: {} }), /Unsupported/);
  await first.rpc('setPin', { threadId: f.thread.id, pinned: true });
  assert.deepEqual((await second.rpc('metadata')).pins, [f.thread.id]);
  await first.rpc('savePreferences', { patch: { messagePin: { threadId: f.thread.id, itemId: 'reply', turnId: 'turn', preview: 'Earlier reply', pinned: true } } });
  const syncedPin = (await second.rpc('metadata')).preferences.messagePins[hello.machine].chat[0];
  assert.equal(syncedPin.itemId, 'reply');
  assert.match(syncedPin.pinId, /^[a-f0-9-]{36}$/);
  await first.rpc('setPin', { threadId: f.thread.id, pinned: false });
  await first.rpc('savePreferences', { patch: { messagePin: { threadId: f.thread.id, itemId: 'reply', pinned: false } } });
  const unpinned = await second.rpc('metadata');
  assert.deepEqual(unpinned.pins, []);
  assert.deepEqual(unpinned.preferences.messagePins[hello.machine], {});
  const shortcuts = [{ id: 'test', label: 'Tests', prompt: 'Run tests', mode: 'fill',
    workflow: { condition: 'Clean', steps: ['Fix'], maxIterations: 50 } }, { id: 'review', label: 'Review', prompt: 'Review this' }];
  const preferences = await first.rpc('savePreferences', { patch: { shortcuts }, base: 0 });
  assert.ok(preferences.shortcutRevision > 0);
  assert.deepEqual((await second.rpc('metadata')).preferences.shortcuts, shortcuts);
  await assert.rejects(second.rpc('savePreferences', { patch: { shortcuts: [] }, base: 0 }), /another device/);
  const changed = [{ ...shortcuts[0], label: 'Updated tests' }, shortcuts[1]];
  await first.rpc('savePreferences', { patch: { shortcuts: changed }, base: preferences.shortcutRevision });
  const moved = await second.rpc('savePreferences', { patch: { shortcutMove: { id: 'review', targetId: 'test', after: false } } });
  assert.deepEqual(moved.shortcuts, [changed[1], changed[0]]);
  const unchanged = await second.rpc('savePreferences', { patch: { shortcutMove: { id: 'review', targetId: 'test', after: false } } });
  assert.equal(unchanged.shortcutRevision, moved.shortcutRevision);
  const next = once(first.events, 'notification');
  f.connections[1].emit('notification', { id: 'answer-id', method: 'item/tool/requestUserInput', params: { threadId: f.thread.id } });
  assert.equal((await next)[0].id, 'answer-id');
  await first.rpc('respond', { id: 'answer-id', result: { answers: {} } });
  assert.equal(f.connections[1].answer.id, 'answer-id');
});

test('Android clones, archives and restores on the shared agent, respecting active turns and edit locks', async t => {
  const f = await fixture(t), phone = await f.connect(), other = await f.connect();
  const { agents } = await phone.rpc('initialize', { protocol: 1 });
  await other.rpc('initialize', { protocol: 1 });
  for (const method of ['thread/fork', 'thread/archive', 'thread/unarchive']) assert.ok(agents[0].methods.includes(method));
  const threadId = f.thread.id;
  const rpc = (method, params = { threadId }) => phone.rpc('rpc', { method, params });
  const clone = await rpc('thread/fork', { threadId, approvalPolicy: 'on-request', sandbox: 'read-only', path: '/elsewhere' });
  assert.equal(clone.thread.id, 'copy');
  assert.deepEqual(f.calls.at(-1)[1], { threadId, approvalPolicy: 'on-request', sandbox: 'read-only', serviceTier: null, excludeTurns: true, deferGoalContinuation: true });
  await phone.rpc('setPin', { threadId, pinned: true });
  const token = await other.rpc('editLock', { threadId });
  await assert.rejects(rpc('thread/archive'), /editing/);
  await other.rpc('editLock', { threadId, token });
  f.thread.status.type = 'active';
  await assert.rejects(rpc('thread/archive'), /active/);
  assert.deepEqual((await phone.rpc('metadata')).pins, [threadId]);
  f.thread.status.type = 'idle';
  await rpc('thread/archive');
  assert.deepEqual((await phone.rpc('metadata')).pins, []);
  assert.deepEqual((await rpc('thread/list', {})).data, []);
  assert.deepEqual((await rpc('thread/list', { archived: true, cursor: 'next' })).data, [f.thread]);
  assert.deepEqual(f.calls.at(-1)[1], { provider: 'codex', archived: true, cursor: 'next', limit: 100, modelProviders: [] });
  f.thread.turns = [{ items: [{ text: 'x'.repeat(16 * 1024 * 1024) }] }];
  assert.deepEqual(await rpc('thread/unarchive'), {});
  delete f.thread.turns;
  assert.deepEqual((await rpc('thread/list', {})).data, [f.thread]);
});

test('Android archive and restore protect shared titles, projects and schedules across desktop connections', async t => {
  const f = await fixture(t), phone = await f.connect();
  const { machine } = await phone.rpc('initialize', { protocol: 1 });
  const desktop = new SharedScheduleDatabase(f.config.database);
  t.after(() => desktop.close());
  const threadId = f.thread.id, key = stateKey('thread', machine, threadId);
  const saved = { id: threadId, name: 'Saved title', preview: 'Original', project: 'shared-project', createdAt: 1, updatedAt: 2, provider: 'codex' };
  const publish = (value, base = 0) => desktop.request('state-push', {
    operations: [{ opId: randomUUID(), kind: 'thread', id: threadId, machine, value, base }]
  }, 'desktop').result[0].current;
  const original = publish(saved);
  const schedule = () => desktop.request('create', { id: randomUUID(), hours: 1, message: {
    machine, thread: f.thread, text: 'Check', images: [], input: [{ type: 'text', text: 'Check' }],
    mode: 'default', access: { sandbox: 'read-only', approvalPolicy: 'never' }, turnSettings: { threadId }
  } }, 'desktop').result;
  const agent = f.connections[1], call = agent.call.bind(agent);
  let duringArchive;
  agent.call = async (method, params) => {
    if (method === 'thread/archive') {
      try { schedule(); } catch (error) { duringArchive = error; }
    }
    return call(method, params);
  };
  const rpc = method => phone.rpc('rpc', { method, params: { threadId } });
  await rpc('thread/archive');
  assert.match(duringArchive?.message, /archiv/i);
  const archived = desktop.state.get(key);
  assert.equal(archived.value, null);
  assert.deepEqual(archived.archivedThread, saved);
  assert.equal(publish(saved, original.revision).value, null);
  assert.throws(schedule, /archiv/i);
  await rpc('thread/unarchive');
  assert.deepEqual(desktop.state.get(key).value, saved);
  assert.equal(schedule().status, 'pending');
  await assert.rejects(rpc('thread/archive'), /scheduled messages/);
  assert.deepEqual(desktop.state.get(key).value, saved);
});

test('mobile archive sync retries failed writes on restart and refresh without replaying native changes', async t => {
  const f = await fixture(t);
  let phone = await f.connect();
  const { machine } = await phone.rpc('initialize', { protocol: 1 });
  const desktop = new SharedScheduleDatabase(f.config.database);
  t.after(() => desktop.close());
  const threadId = f.thread.id, key = stateKey('thread', machine, threadId);
  const rpc = method => phone.rpc('rpc', { method, params: { threadId } });
  const failWrites = () => desktop.db.exec(`CREATE TRIGGER fail_sync BEFORE INSERT ON sync_entries
    WHEN NEW.kind='thread' BEGIN SELECT RAISE(ABORT,'write interrupted'); END;`);
  const resumeWrites = () => desktop.db.exec('DROP TRIGGER fail_sync');
  f.thread.name = 'Saved title';
  await phone.rpc('setPin', { threadId, pinned: true });
  failWrites();
  assert.deepEqual(await rpc('thread/archive'), { syncPending: true });
  resumeWrites();
  assert.throws(() => desktop.request('import', { task: { id: randomUUID(), status: 'pending', machine,
    threadId, cwd: f.thread.cwd, prompt: 'Check', runAt: new Date(Date.now() + 60000).toISOString() } }, 'desktop'), /archive/i);
  await f.stop();
  await f.restart();
  await until(() => desktop.state.get(key)?.value === null, 'Pending archive was not published on startup');
  phone = await f.connect();
  await phone.rpc('initialize', { protocol: 1 });
  assert.equal(desktop.state.get(key).value, null);
  assert.deepEqual((await phone.rpc('metadata')).pins, []);
  failWrites();
  assert.deepEqual(await rpc('thread/unarchive'), { syncPending: true });
  resumeWrites();
  assert.equal(desktop.state.get(key).value, null);
  const refreshed = once(phone.events, 'notification', { signal: AbortSignal.timeout(5000) });
  await phone.rpc('metadata');
  assert.equal((await refreshed)[0].method, 'conversations/synced');
  assert.equal(desktop.state.get(key).value.name, f.thread.name);
  assert.deepEqual(f.calls.map(([method]) => method).filter(method => method.includes('archive')), ['thread/archive', 'thread/unarchive']);
  assert.equal(desktop.db.prepare('SELECT count(*) AS count FROM mobile_archive_pending').get().count, 0);
});

test('a failed restore sync retries after the phone disconnects without a refresh or restart', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t), phone = await f.connect();
  const { machine } = await phone.rpc('initialize', { protocol: 1 });
  const desktop = new SharedScheduleDatabase(f.config.database);
  t.after(() => desktop.close());
  const threadId = f.thread.id;
  const rpc = method => phone.rpc('rpc', { method, params: { threadId } });
  await rpc('thread/archive');
  desktop.db.exec(`CREATE TRIGGER fail_sync BEFORE INSERT ON sync_entries
    WHEN NEW.kind='thread' BEGIN SELECT RAISE(ABORT,'write interrupted'); END;`);
  assert.deepEqual(await rpc('thread/unarchive'), { syncPending: true });
  phone.socket.destroy();
  await once(phone.socket, 'close');
  desktop.db.exec('DROP TRIGGER fail_sync');
  t.mock.timers.tick(5000);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(desktop.state.get(stateKey('thread', machine, threadId)).value?.id, threadId);
  assert.equal(desktop.request('import', { task: { id: randomUUID(), status: 'pending', machine,
    threadId, cwd: f.thread.cwd, prompt: 'Check', runAt: new Date(Date.now() + 60000).toISOString() } }, 'desktop').result.status, 'pending');
  assert.equal(f.calls.filter(([method]) => method === 'thread/unarchive').length, 1);
});

test('an unsuccessful native archive never hides or unpins the chat on refresh', async t => {
  const f = await fixture(t), phone = await f.connect();
  const { machine } = await phone.rpc('initialize', { protocol: 1 });
  const threadId = f.thread.id;
  await phone.rpc('setPin', { threadId, pinned: true });
  const agent = f.connections[1], call = agent.call.bind(agent);
  agent.call = async (method, params) => {
    if (method === 'thread/archive') throw new Error('Native archive failed');
    return call(method, params);
  };
  await assert.rejects(phone.rpc('rpc', { method: 'thread/archive', params: { threadId } }), /Native archive failed/);
  const refreshed = once(phone.events, 'notification', { signal: AbortSignal.timeout(5000) });
  assert.deepEqual((await phone.rpc('metadata')).pins, [threadId]);
  await refreshed;
  const desktop = new SharedScheduleDatabase(f.config.database);
  t.after(() => desktop.close());
  assert.equal(desktop.state.get(stateKey('thread', machine, threadId)), null);
  assert.equal(desktop.db.prepare('SELECT count(*) AS count FROM mobile_archive_pending').get().count, 0);
});

test('a failed Undo preserves an earlier archive and blocks new schedules', async t => {
  const f = await fixture(t), phone = await f.connect();
  const { machine } = await phone.rpc('initialize', { protocol: 1 });
  const desktop = new SharedScheduleDatabase(f.config.database);
  t.after(() => desktop.close());
  const threadId = f.thread.id;
  const rpc = method => phone.rpc('rpc', { method, params: { threadId } });
  desktop.db.exec(`CREATE TRIGGER fail_sync BEFORE INSERT ON sync_entries
    WHEN NEW.kind='thread' BEGIN SELECT RAISE(ABORT,'write interrupted'); END;`);
  assert.deepEqual(await rpc('thread/archive'), { syncPending: true });
  await assert.rejects(rpc('thread/unarchive'), /write interrupted/);
  assert.ok(!f.calls.some(([method]) => method === 'thread/unarchive'));
  desktop.db.exec('DROP TRIGGER fail_sync');
  const agent = f.connections[1], call = agent.call.bind(agent);
  agent.call = async (method, params) => {
    if (method === 'thread/unarchive') throw new Error('Undo failed');
    return call(method, params);
  };
  await assert.rejects(rpc('thread/unarchive'), /Undo failed/);
  const refreshed = once(phone.events, 'notification', { signal: AbortSignal.timeout(5000) });
  await phone.rpc('metadata');
  await refreshed;
  assert.equal(desktop.state.get(stateKey('thread', machine, threadId)).value, null);
  assert.throws(() => desktop.request('import', { task: { id: randomUUID(), status: 'pending', machine,
    threadId, cwd: f.thread.cwd, prompt: 'Check', runAt: new Date(Date.now() + 60000).toISOString() } }, 'desktop'), /archive/i);
});

test('upgrading a failed v6 Undo reconciles the native archive before allowing schedules', async t => {
  const f = await fixture(t), phone = await f.connect();
  const { machine } = await phone.rpc('initialize', { protocol: 1 });
  const desktop = new SharedScheduleDatabase(f.config.database);
  t.after(() => desktop.close());
  const threadId = f.thread.id;
  await phone.rpc('setPin', { threadId, pinned: true });
  await f.connections[1].call('thread/archive', { threadId });
  await f.stop();
  // v6 replaced the pending archive with an Undo that failed in Codex.
  desktop.db.prepare('INSERT INTO mobile_archive_pending VALUES(?,?,0)').run(machine, threadId);
  await f.restart();
  const schedule = () => desktop.request('import', { task: { id: randomUUID(), status: 'pending', machine,
    threadId, cwd: f.thread.cwd, prompt: 'Check', runAt: new Date(Date.now() + 60000).toISOString() } }, 'desktop');
  assert.throws(schedule, /archive/i);
  await until(() => desktop.state.get(stateKey('thread', machine, threadId))?.value === null, 'Failed Undo lost the archive');
  const upgraded = await f.connect();
  await upgraded.rpc('initialize', { protocol: 1 });
  assert.deepEqual((await upgraded.rpc('metadata')).pins, []);
  assert.equal(desktop.state.get(stateKey('thread', machine, threadId)).value, null);
  assert.equal(desktop.db.prepare('SELECT count(*) AS count FROM mobile_archive_pending').get().count, 0);
  assert.throws(schedule, /archive/i);
});

test('a restored conversation accepts desktop schedules after restart without a phone', async t => {
  const f = await fixture(t), phone = await f.connect();
  const { machine } = await phone.rpc('initialize', { protocol: 1 });
  const desktop = new SharedScheduleDatabase(f.config.database);
  t.after(() => desktop.close());
  const threadId = f.thread.id, key = stateKey('thread', machine, threadId);
  await phone.rpc('rpc', { method: 'thread/archive', params: { threadId } });
  await f.connections[1].call('thread/unarchive', { threadId });
  await f.stop();
  desktop.db.prepare('INSERT INTO mobile_archive_pending VALUES(?,?,0)').run(machine, threadId);
  await f.restart();
  const check = await f.connect();
  await check.rpc('initialize', { protocol: 1, setupCheck: true });
  check.socket.destroy();
  await until(() => desktop.state.get(key)?.value?.id === threadId, 'Restore did not sync without a phone');
  assert.equal(desktop.request('import', { task: { id: randomUUID(), status: 'pending', machine,
    threadId, cwd: f.thread.cwd, prompt: 'Check', runAt: new Date(Date.now() + 60000).toISOString() } }, 'desktop').result.status, 'pending');
});

test('archive recovery retries without a phone after a connection error and an expired lease', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const f = await fixture(t), { machine } = f.config, threadId = f.thread.id;
  const desktop = new SharedScheduleDatabase(f.config.database);
  t.after(() => desktop.close());
  await f.stop();
  desktop.db.prepare('INSERT INTO mobile_archive_pending VALUES(?,?,0)').run(machine, threadId);
  desktop.request('edit-lock', { machine, threadId, archive: true }, 'old-process');
  t.mock.method(f.connections[0].constructor.prototype, 'connect', async () => { throw new Error('offline'); }, { times: 1 });
  await f.restart(message => assert.match(message, /retry/));
  for (let i = 0; i < 12; i++) {
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(15000);
  }
  assert.equal(f.calls.filter(([method]) => method === 'thread/read').length, 1);
  assert.equal(desktop.db.prepare('SELECT count(*) AS count FROM mobile_archive_pending').get().count, 0);
  assert.equal(desktop.request('import', { task: { id: randomUUID(), status: 'pending', machine,
    threadId, cwd: f.thread.cwd, prompt: 'Check', runAt: new Date(Date.now() + 60000).toISOString() } }, 'desktop').result.status, 'pending');
});

test('a new restore gets its first retry while an unrelated archive is backing off', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const f = await fixture(t), { machine } = f.config, threadId = f.thread.id;
  await f.stop();
  const desktop = new SharedScheduleDatabase(f.config.database);
  t.after(() => desktop.close());
  desktop.db.prepare('INSERT INTO mobile_archive_pending VALUES(?,?,1)').run(machine, 'unavailable');
  const agent = f.connections[0].constructor.prototype, call = agent.call;
  let failedReads = 0;
  t.mock.method(agent, 'call', async function(method, params) {
    if (params.threadId === 'unavailable') { failedReads++; throw new Error('timeout'); }
    return call.call(this, method, params);
  });
  const advance = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
  };
  await f.restart(message => assert.match(message, /retry/));
  for (const ms of [0, 5000, 10000, 20000, 40000]) await advance(ms);
  assert.equal(failedReads, 5);
  const phone = await f.connect();
  await phone.rpc('initialize', { protocol: 1 });
  const rpc = method => phone.rpc('rpc', { method, params: { threadId } });
  await rpc('thread/archive');
  desktop.db.exec(`CREATE TRIGGER fail_sync BEFORE INSERT ON sync_entries
    WHEN NEW.kind='thread' BEGIN SELECT RAISE(ABORT,'write interrupted'); END;`);
  assert.deepEqual(await rpc('thread/unarchive'), { syncPending: true });
  desktop.db.exec('DROP TRIGGER fail_sync');
  await advance(5000);
  assert.equal(desktop.state.get(stateKey('thread', machine, threadId)).value?.id, threadId);
  assert.equal(failedReads, 5);
  await advance(55000);
  assert.equal(failedReads, 6);
});

for (const simultaneous of [false, true]) test(simultaneous
  ? 'a fresh restore takes priority when eight older retries are due at the same time'
  : 'a new restore retries while eight unrelated archive reads are timing out', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const f = await fixture(t), { machine } = f.config, threadId = f.thread.id;
  const desktop = new SharedScheduleDatabase(f.config.database);
  t.after(() => desktop.close());
  await f.stop();
  const insert = desktop.db.prepare('INSERT INTO mobile_archive_pending VALUES(?,?,1)');
  for (let i = 0; i < 8; i++) insert.run(machine, 'aa' + i);
  const agent = f.connections[0].constructor.prototype, call = agent.call;
  const release = Promise.withResolvers(), reads = [];
  let slow = !simultaneous, running = 0, peak = 0;
  t.mock.method(agent, 'call', async function(method, params, timeout) {
    if (method !== 'thread/read' || !timeout) return call.call(this, method, params);
    if (!slow) throw new Error('offline');
    reads.push(params.threadId);
    peak = Math.max(peak, ++running);
    try {
      if (params.threadId === threadId) return await call.call(this, method, params);
      await Promise.race([release.promise, new Promise(resolve => setTimeout(resolve, timeout))]);
      throw new Error('timeout');
    } finally { running--; }
  });
  await f.restart(message => assert.match(message, /retry/));
  try {
    const phone = await f.connect();
    await phone.rpc('initialize', { protocol: 1 });
    const rpc = method => phone.rpc('rpc', { method, params: { threadId } });
    await rpc('thread/archive');
    desktop.db.exec(`CREATE TRIGGER fail_sync BEFORE INSERT ON sync_entries
      WHEN NEW.kind='thread' BEGIN SELECT RAISE(ABORT,'write interrupted'); END;`);
    assert.deepEqual(await rpc('thread/unarchive'), { syncPending: true });
    desktop.db.exec('DROP TRIGGER fail_sync');
    slow = true;
    t.mock.timers.tick(5000);
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(desktop.state.get(stateKey('thread', machine, threadId)).value?.id, threadId);
    assert.equal(peak, 2);
    assert.equal(reads.indexOf(threadId), simultaneous ? 0 : 2);
    assert.equal(new Set(reads).size, reads.length);
    assert.equal(desktop.request('import', { task: { id: randomUUID(), status: 'pending', machine,
      threadId, cwd: f.thread.cwd, prompt: 'Check', runAt: new Date(Date.now() + 60000).toISOString() } }, 'desktop').result.status, 'pending');
  } finally { release.resolve(); }
});

test('a disconnected archive worker leaves the next restore for the healthy worker', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const f = await fixture(t), { machine } = f.config;
  await f.stop();
  const desktop = new SharedScheduleDatabase(f.config.database);
  t.after(() => desktop.close());
  const insert = desktop.db.prepare('INSERT INTO mobile_archive_pending VALUES(?,?,0)');
  for (const id of ['a', 'b', 'c']) insert.run(machine, id);
  const reads = [];
  t.mock.method(f.connections[0].constructor.prototype, 'call', async function(method, { threadId }) {
    reads.push(threadId);
    if (reads.length === 1) { this.disconnect(); throw new Error('connection lost'); }
    return { thread: { ...f.thread, id: threadId, archived: false } };
  });
  await f.restart(message => assert.match(message, /retry/));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const pending = desktop.db.prepare('SELECT id FROM mobile_archive_pending');
  assert.deepEqual(pending.all().map(row => row.id), [reads[0]]);
  t.mock.timers.tick(5000);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.all().length, 0);
  assert.deepEqual(reads.slice(3), [reads[0]]);
});

test('archive recovery sends the first update immediately and batches the rest across async reads', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const f = await fixture(t), phone = await f.connect();
  const { machine } = await phone.rpc('initialize', { protocol: 1 });
  const desktop = new SharedScheduleDatabase(f.config.database);
  t.after(() => desktop.close());
  const insert = desktop.db.prepare('INSERT INTO mobile_archive_pending VALUES(?,?,1)');
  for (let i = 0; i < 20; i++) insert.run(machine, 'chat' + i);
  let reads = 0;
  const events = [], lastRead = Promise.withResolvers();
  phone.events.on('notification', event => events.push(event.method));
  f.connections.at(-1).call = async (method, { threadId }) => {
    await new Promise(resolve => setImmediate(resolve));
    if (++reads === 20) lastRead.resolve();
    return { thread: { ...f.thread, id: threadId, archived: true } };
  };
  await phone.rpc('metadata');
  await lastRead.promise;
  await phone.rpc('metadata');
  assert.equal(desktop.db.prepare('SELECT count(*) n FROM mobile_archive_pending').get().n, 0);
  assert.deepEqual(events, ['conversations/synced']);
  t.mock.timers.tick(500);
  await phone.rpc('metadata');
  assert.deepEqual(events, ['conversations/synced', 'conversations/synced']);
});

test('phones share startup archive checks and receive updates before failed reads retry', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const f = await fixture(t);
  await f.stop();
  const desktop = new SharedScheduleDatabase(f.config.database);
  t.after(() => desktop.close());
  const insert = desktop.db.prepare('INSERT INTO mobile_archive_pending VALUES(?,?,1)');
  for (let i = 0; i < 9; i++) insert.run(f.config.machine, 'chat' + i);
  const started = Promise.withResolvers(), release = Promise.withResolvers(), reads = [];
  const slowReads = Promise.withResolvers();
  let available = false;
  t.mock.method(f.connections[0].constructor.prototype, 'call', async (method, { threadId }) => {
    reads.push(threadId);
    started.resolve();
    await release.promise;
    if (!available && threadId !== 'chat0') {
      await slowReads.promise;
      throw new Error('timeout');
    }
    return { thread: { ...f.thread, id: threadId, archived: true } };
  });
  await f.restart(message => assert.match(message, /retry/));
  await started.promise;
  const phones = await Promise.all([f.connect(), f.connect()]);
  const updates = () => Promise.all(phones.map(phone => once(phone.events, 'notification', { signal: AbortSignal.timeout(2000) })));
  const first = updates();
  try {
    await Promise.all(phones.map(phone => phone.rpc('initialize', { protocol: 1 })));
  } finally { release.resolve(); }
  try {
    for (const [event] of await first) assert.equal(event.method, 'conversations/synced');
    assert.deepEqual([...reads].sort(), ['chat0', 'chat1', 'chat2']);
  } finally { slowReads.resolve(); }
  await Promise.all(phones.map(phone => phone.rpc('metadata')));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 9);
  available = true;
  const retry = updates();
  t.mock.timers.tick(5000);
  for (const [event] of await retry) assert.equal(event.method, 'conversations/synced');
  assert.equal(reads.length, 17);
  assert.equal(reads.filter(id => id === 'chat0').length, 1);
});

test('failed mobile unlock stops renewal so another device can acquire the expired lease', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const f = await fixture(t), phone = await f.connect();
  const { machine } = await phone.rpc('initialize', { protocol: 1 });
  const desktop = new SharedScheduleDatabase(f.config.database);
  t.after(() => desktop.close());
  const threadId = f.thread.id;
  const token = await phone.rpc('editLock', { threadId });
  desktop.db.exec("CREATE TRIGGER fail_unlock BEFORE DELETE ON leases BEGIN SELECT RAISE(ABORT,'unlock failed'); END;");
  await assert.rejects(phone.rpc('editLock', { threadId, token }), /unlock failed/);
  desktop.db.exec('DROP TRIGGER fail_unlock');
  for (let i = 0; i < 3; i++) t.mock.timers.tick(20000);
  assert.ok(desktop.request('edit-lock', { machine, threadId }, 'desktop').result.token);
});

test('slow archive recovery never blocks setup, connection or metadata', { timeout: 5000 }, async t => {
  const f = await fixture(t), setup = await f.connect();
  const desktop = new SharedScheduleDatabase(f.config.database);
  t.after(() => desktop.close());
  desktop.db.prepare('INSERT INTO mobile_archive_pending VALUES(?,?,?)').run(f.config.machine, f.thread.id, 1);
  await setup.rpc('initialize', { protocol: 1, setupCheck: true });
  assert.equal(f.calls.length, 0);
  const phone = await f.connect(), agent = f.connections.at(-1), call = agent.call.bind(agent);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  agent.call = async (method, params) => {
    if (method === 'thread/read') { started.resolve(); await release.promise; }
    return call(method, params);
  };
  const refreshed = once(phone.events, 'notification', { signal: AbortSignal.timeout(5000) });
  try {
    await phone.rpc('initialize', { protocol: 1 });
    await started.promise;
    assert.deepEqual((await phone.rpc('metadata')).pins, []);
  } finally { release.resolve(); }
  assert.equal((await refreshed)[0].method, 'conversations/synced');
  assert.equal(f.calls.length, 1);
});

test('mobile shortcut saves preserve explicit limits near the sync size cap', async t => {
  const client = await (await fixture(t)).connect();
  await client.rpc('initialize', { protocol: 1 });
  const shortcuts = Array.from({ length: 10 }, (_, i) => ({ id: String(i), label: 'Review', prompt: 'Check', mode: 'fill',
    workflow: { condition: 'Clean', steps: Array(5).fill('x'.repeat(20000)), maxIterations: 50 } }));
  const saved = await client.rpc('savePreferences', { patch: { shortcuts }, base: 0 });
  shortcuts[0].workflow.maxIterations = 10;
  for (const flow of shortcuts.slice(1)) flow.prompt += 'x'.repeat(Math.min(19000, 1048576 - 150 - Buffer.byteLength(JSON.stringify(shortcuts))));
  const result = await client.rpc('savePreferences', { patch: { shortcuts }, base: saved.shortcutRevision });
  assert.deepEqual(result.shortcuts.map(item => item.workflow.maxIterations), shortcuts.map(item => item.workflow.maxIterations));
});

test('a lost schedule runner can recover its identity and review an unconfirmed delivery on Android', { timeout: 10000 }, async t => {
  const f = await fixture(t, true);
  await f.companion.tick();
  assert.throws(() => recoverRunner(f.config), /Stop the companion/);
  const desktop = new SharedScheduleDatabase(f.config.database);
  try {
    const owner = desktop.getRunner(f.config.machine);
    const now = Date.now();
    const message = {
      machine: f.config.machine, thread: f.thread, text: 'Check delivery', images: [],
      input: [{ type: 'text', text: 'Check delivery' }], mode: 'default', access: { sandbox: 'read-only', approvalPolicy: 'never' },
      turnSettings: { threadId: f.thread.id }
    };
    const { id } = desktop.request('create', { message, hours: 1 }, 'desktop', now - 3601000).result;
    const { token } = desktop.request('claim', { id }, owner, now).result;
    desktop.request('begin', { id, token }, owner, now);
    desktop.request('finish', { id, token, status: 'unconfirmed' }, owner, now);

    await f.stop();
    assert.throws(() => recoverRunner(f.config), /existing runner file/);
    fs.renameSync(f.config.runnerFile, f.config.runnerFile + '.saved');
    await assert.rejects(f.restart(), /--recover-runner/);
    recoverRunner(f.config);
    assert.equal(JSON.parse(fs.readFileSync(f.config.runnerFile, 'utf8')).device, owner);
    await f.restart();
    const phone = await f.connect();
    await phone.rpc('initialize', { protocol: 1 });
    const [task] = await phone.rpc('schedules');
    assert.equal(task.id, id);
    assert.equal(task.shared, true);
    assert.equal(task.status, 'unconfirmed');
    assert.equal((await phone.rpc('scheduleDismiss', { id })).status, 'cancelled');
    assert.equal(desktop.get(id).dismissed, true);
    assert.equal(f.turns.length, 0);
  } finally { desktop.close(); }
});

test('shared mobile schedules are idempotent and delivered once by the server with the apps closed', { timeout: 10000 }, async t => {
  const f = await fixture(t, true);
  await f.companion.tick();
  const phone = await f.connect();
  const hello = await phone.rpc('initialize', { protocol: 1 });
  assert.equal(hello.serverScheduling, true);
  assert.equal(hello.scheduleRunNow, true);
  assert.equal(hello.scheduleDraftMatching, true);
  const id = randomUUID();
  const message = {
    draftId: id, machine: hello.machine, thread: f.thread, text: 'Review the test', images: [],
    input: [{ type: 'text', text: 'Review the test' }], mode: 'default', access: { sandbox: 'read-only', approvalPolicy: 'never' },
    turnSettings: { threadId: f.thread.id, cwd: f.thread.cwd, approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' } }
  };
  const argumentsForCreate = { id, message, hours: 1 };
  await assert.rejects(phone.rpc('scheduleCreate', { ...argumentsForCreate, hours: -1 }), error => error.requestNotSent === true);
  assert.equal((await phone.rpc('scheduleCreate', argumentsForCreate)).id, id);
  assert.equal((await phone.rpc('scheduleCreate', argumentsForCreate)).id, id);
  await assert.rejects(phone.rpc('rpc', { method: 'thread/archive', params: { threadId: f.thread.id } }), /scheduled messages/);
  const retryId = randomUUID();
  assert.equal((await phone.rpc('scheduleCreate', { ...argumentsForCreate, id: retryId })).id, id);
  await assert.rejects(phone.rpc('scheduleCreate', {
    ...argumentsForCreate, id: retryId,
    message: { ...message, text: 'Edited retry', input: [{ type: 'text', text: 'Edited retry' }] }
  }), /already exists for this draft/);
  const identity = { id, threadId: f.thread.id, draftId: id };
  assert.deepEqual(await phone.rpc('scheduleIdentity', identity), { matches: true });
  assert.deepEqual(await phone.rpc('scheduleIdentity', { ...identity, draftId: randomUUID() }), { matches: false });
  assert.equal(await phone.rpc('scheduleIdentity', { ...identity, threadId: 'unrelated' }), null);
  const schedules = await phone.rpc('schedules');
  assert.equal(schedules.length, 1);
  const page = await phone.rpc('schedules', { after: '' });
  assert.deepEqual(page, { tasks: schedules, next: null, revision: page.revision });
  assert.match(page.revision, /^[0-9a-f]{32}$/);
  assert.deepEqual(await phone.rpc('schedules', { after: '', revision: page.revision }), { unchanged: true, revision: page.revision });
  assert.deepEqual(await phone.rpc('schedules', { after: id }), { tasks: [], next: null, revision: page.revision });
  const token = await phone.rpc('editLock', { threadId: f.thread.id });
  const now = Date.now();
  const runAt = new Date(now + 3600000).toISOString();
  assert.equal((await phone.rpc('scheduleEdit', { id, token, patch: { text: 'Run this offline', runAt } })).prompt, 'Run this offline');
  await assert.rejects(phone.rpc('scheduleRunNow', { id }), /Close the scheduled editor/);
  await phone.rpc('editLock', { threadId: f.thread.id, token });
  f.thread.status = { type: 'active' };
  await phone.rpc('scheduleRunNow', { id });
  assert.ok(Date.parse((await phone.rpc('schedules'))[0].runAt) <= Date.now());
  assert.equal(f.turns.length, 0);
  phone.socket.destroy();

  const desktop = new SharedScheduleDatabase(f.config.database);
  try {
    assert.equal(desktop.request('claim', { id }, 'desktop', now + 1000).result, null);
    await f.companion.tick();
    f.thread.status = { type: 'idle' };
    await f.companion.tick();
    await f.companion.tick();
    assert.equal(f.turns.length, 1);
    assert.equal(f.calls.find(([method]) => method === 'turn/start')[1].input[0].text, 'Run this offline');
    const saved = desktop.get(id);
    assert.equal(saved.status, 'sent');
    assert.equal(saved.active, false);
    assert.equal(saved.turnId, f.turns[0].id);
  } finally { desktop.close(); }
});

test('excess concurrent requests can retry on the same socket', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const phone = await f.connect();
  await phone.rpc('initialize', { protocol: 1 });
  let release;
  const parked = new Promise(resolve => { release = resolve; });
  f.connections.at(-1).call = () => parked;
  const reads = Array.from({ length: 24 }, () => phone.rpc('rpc', { method: 'thread/read', params: { threadId: f.thread.id } }));
  try { await assert.rejects(phone.rpc('metadata'), /Server busy.*Retry/); }
  finally { release({ thread: f.thread }); }
  assert.equal((await Promise.all(reads)).length, 24);
  assert.deepEqual((await phone.rpc('metadata')).pins, []);
});

function mobileBridge(sent, storage = new Map(), clock = {}) {
  const errors = [];
  const bridge = { postMessage: line => sent.push(JSON.parse(line)) };
  const window = { remoteAndroid: bridge, remoteCodexMobile: true };
  const scripts = ['../workflow-rules.js', '../openrouter.js', '../shortcut-files.js', '../android/web/android.js'];
  require('node:vm').runInNewContext(scripts.map(name => fs.readFileSync(require.resolve(name), 'utf8')).join('\n'), {
    AbortController, AbortSignal, structuredClone,
    window, showError: error => errors.push(error.message), TextEncoder, crypto: require('node:crypto').webcrypto,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    document: { body: { classList: { toggle() {} } } }, clearTimeout, addEventListener() {},
    // Long timers of a page that is done must not keep the tests waiting.
    setTimeout: (run, delay) => { const timer = setTimeout(run, delay); if (delay >= 20000) timer.unref(); return timer; }, ...clock
  });
  return { bridge, window, errors };
}

test('Android retains local theme and sound settings and keeps SSH alive only for runnable workflows', async () => {
  const sent = [], storage = new Map(), { bridge, errors, window: { agent } } = mobileBridge(sent, storage);
  await agent.savePreferences({ theme: 'nord', completionSound: false, completionVolume: 22 });
  const saved = await mobileBridge([], storage).window.agent.preferences();
  assert.equal(saved.theme, 'nord');
  assert.equal(saved.completionSound, false);
  assert.equal(saved.completionVolume, 22);
  const reply = async (method, result, error) => {
    await new Promise(resolve => setImmediate(resolve));
    const call = sent.shift();
    assert.equal(call?.method, method);
    bridge.onmessage({ data: JSON.stringify({ id: call.id, result, error }) });
    return call.params;
  };
  const settings = agent.settings();
  await reply('app/settings', { configured: true });
  await settings;
  const connect = agent.connect();
  await reply('app/connect', true);
  const machine = 'access:fixture';
  await reply('initialize', { machine });
  await connect;
  const queue = { machine, messages: [{ workflowShortcut: {} }] };
  agent.workflowActivity(0, [{ ...queue, paused: true }, { ...queue, machine: 'other' }, { machine, messages: [{}] }]);
  assert.equal(sent.length, 0);
  agent.workflowActivity(0, [queue]);
  assert.equal((await reply('app/workflow', null, 'Cannot start service')).active, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(errors, ['Cannot start service']);
  agent.workflowActivity(0, [queue]);
  assert.equal((await reply('app/workflow')).active, true);
  agent.workflowActivity(2, []);
  agent.workflowActivity(1, []);
  queue.messages = [{ text: 'Last follow-up' }];
  agent.workflowFinished(true, queue);
  assert.equal((await reply('app/workflowFinished')).completed, true);
  agent.workflowActivity(0, [queue]);
  assert.equal(sent.length, 0);
  queue.messages = [];
  agent.workflowActivity(0, [queue]);
  assert.equal((await reply('app/workflow')).active, false);
  agent.workflowActivity(1, []);
  assert.equal((await reply('app/workflow')).active, true);
  bridge.onmessage({ data: JSON.stringify({ notification: { method: 'connection/closed', params: { message: 'Disconnected' } } }) });
  assert.equal((await reply('app/workflow')).active, false);
});

test('Android retries a changed schedule snapshot and preserves the view if the retry also changes', async () => {
  const sent = [];
  const { bridge, window: { agent } } = mobileBridge(sent);
  const reply = async (method, result) => {
    await new Promise(resolve => setImmediate(resolve));
    const call = sent.shift();
    assert.equal(call?.method, method);
    bridge.onmessage({ data: JSON.stringify({ id: call.id, result }) });
    return call.params;
  };
  const settings = agent.settings();
  await reply('app/settings', { configured: true });
  await settings;
  const connected = agent.connect();
  await reply('app/connect', true);
  await reply('initialize', { machine: 'access:fixture' });
  await connected;

  const first = agent.scheduledTasks();
  await reply('schedules', { tasks: [{ id: 'first' }], next: 'first', revision: 'a' });
  await reply('schedules', { tasks: [{ id: 'second' }], next: null, revision: 'b' });
  assert.equal((await reply('schedules', { tasks: [{ id: 'first' }], next: 'first', revision: 'b' })).after, '');
  await reply('schedules', { tasks: [{ id: 'second' }], next: null, revision: 'b' });
  assert.deepEqual(Array.from(await first, task => task.id), ['first', 'second']);

  const changing = agent.scheduledTasks();
  for (const [before, after] of [['c', 'd'], ['d', 'e']]) {
    await reply('schedules', { tasks: [{ id: 'first' }], next: 'first', revision: before });
    await reply('schedules', { tasks: [{ id: 'second' }], next: null, revision: after });
  }
  assert.equal(await changing, null);
  const unchanged = agent.scheduledTasks();
  assert.equal((await reply('schedules', { unchanged: true, revision: 'b' })).revision, 'b');
  assert.deepEqual(Array.from(await unchanged, task => task.id), ['first', 'second']);
});

test('Android drafts from before revision tracking can be consumed without deleting newer edits', () => {
  const target = { machine: 'access:legacy', kind: 'composer', threadId: 'chat', cwd: '/' };
  const key = 'android-draft:' + JSON.stringify([target.machine, target.kind, target.threadId, null]);
  const legacyDraft = JSON.stringify({ target, draft: { text: 'Saved before the update', images: [] } });
  const storage = new Map([[key, legacyDraft]]);
  const { window: { agent } } = mobileBridge([], storage);
  const saved = agent.draft(target);
  assert.ok(saved.revision);
  assert.equal(storage.get(key), legacyDraft);
  assert.equal(mobileBridge([], storage).window.agent.lastDraft(target.machine).draft.revision, saved.revision);
  assert.equal(agent.consumeDraft(target, saved.revision), true);
  assert.equal(storage.has(key), false);

  storage.set(key, legacyDraft);
  const queuedRevision = agent.draft(target).revision;
  const newerRevision = agent.saveDraft(target, { text: 'Newer draft' });
  assert.equal(agent.consumeDraft(target, queuedRevision), false);
  assert.equal(agent.draft(target).revision, newerRevision);
  assert.equal(agent.draft(target).text, 'Newer draft');
  const destination = { ...target, threadId: 'new-chat' };
  assert.equal(agent.moveDraft(target, destination, queuedRevision), null);
  assert.equal(agent.draft(destination), undefined);
  const movedRevision = agent.moveDraft(target, destination, newerRevision);
  assert.equal(agent.draft(target), undefined);
  assert.equal(agent.draft(destination).text, 'Newer draft');
  assert.equal(agent.consumeDraft(destination, movedRevision), true);
  const recovery = agent.saveDraftIfEmpty(destination, { text: 'First send' });
  assert.equal(recovery, agent.draft(destination).revision);
  assert.equal(agent.saveDraftIfEmpty(destination, { text: 'Another prompt' }), null);
  assert.equal(agent.draft(destination).text, 'First send');
});

test('Android keeps pending sends separate from follow-ups across restarts', () => {
  const storage = new Map(), target = { machine: 'access:android', kind: 'composer', threadId: 'chat', cwd: '/' };
  const agent = mobileBridge([], storage).window.agent;
  const revision = agent.saveDraft(target, { text: 'Original' });
  const recovery = { previousTurnId: 'prior', speed: 'priority', skills: [{ type: 'skill', name: 'cr', path: '/cr' }] };
  assert.equal(agent.consumeDraft(target, revision, 'turn', recovery), true);
  agent.saveDraft(target, { text: 'Follow-up' });
  const reopened = mobileBridge([], storage).window.agent;
  assert.deepEqual(Array.from(reopened.composerDraft(target).turns, row => [row.turnId, row.previousTurnId]), [['turn', 'prior']]);
  assert.equal(reopened.settleDraft(target, 'turn', 'restore').text, 'Original');
  assert.equal(reopened.draft(target).text, 'Follow-up');
  reopened.clearDraft(target);
  reopened.settleDraft(target, 'turn', 'restore');
  assert.equal(reopened.draft(target).text, 'Original');
  assert.equal(reopened.draft(target).recovery.skills[0].path, '/cr');
  assert.equal(reopened.draft(target).recovery.speed, 'priority');
  reopened.consumeDraft(target, revision, 'retry');
  reopened.settleDraft(target, 'retry', 'confirm');
  assert.equal(reopened.draft(target), undefined);
  assert.equal(reopened.composerDraft(target).turns.length, 0);
});

test('the phone app connects again by itself while it is open, and waits longer each time', async () => {
  const sent = [], timers = [], settle = () => new Promise(resolve => setImmediate(resolve));
  let now = 0, attempts = 0;
  const { bridge, window } = mobileBridge(sent, new Map(), { Date: { now: () => now }, state: { options: {} },
    setTimeout: (run, delay) => { const timer = { run, delay }; timers.push(timer); return timer; },
    clearTimeout: timer => { const index = timers.indexOf(timer); if (index >= 0) timers.splice(index, 1); } });
  const receive = value => bridge.onmessage({ data: JSON.stringify(value) });
  const retry = () => timers.find(timer => timer.delay <= 20000 && timer.delay >= 3000);
  const settings = window.agent.settings();
  receive({ id: sent.at(-1).id, result: { configured: true } });
  await settings;
  window.remoteCodexConnect = () => { attempts++; return window.agent.connect().catch(() => {}); };
  const fail = async extra => { receive({ id: sent.at(-1).id, error: 'No signal.', ...extra }); await settle(); };
  const fire = async () => { const timer = retry(); timers.splice(timers.indexOf(timer), 1); timer.run(); await settle(); };

  window.pauseRemoteAndroid();
  await window.agent.connect();
  assert.equal(sent.at(-1).method, 'app/settings', 'Startup waits while backgrounded');
  window.resumeRemoteAndroid();
  assert.equal(sent.at(-1).method, 'app/connect', 'Resuming starts the deferred first connection');
  const waits = [];
  for (let i = 0; i < 5; i++) { await fail({ retry: true }); waits.push(retry().delay); await fire(); }
  assert.deepEqual(waits, [3000, 6000, 12000, 20000, 20000]);
  assert.equal(attempts, 6);

  receive({ id: sent.at(-1).id, result: true }); await settle();
  receive({ id: sent.at(-1).id, result: { machine: 'access:m1' } }); await settle();
  now = 60000;
  receive({ notification: { method: 'connection/closed', params: { message: 'Lost.', retry: true } } }); await settle();
  assert.equal(retry().delay, 3000, 'A connection that worked for a while starts over');
  window.pauseRemoteAndroid();
  assert.equal(retry(), undefined, 'A closed app does not connect');

  window.resumeRemoteAndroid(); await settle();
  assert.equal(attempts, 7);
  for (const method of ['app/connect', 'initialize']) {
    if (method === 'initialize') { receive({ id: sent.at(-1).id, result: true }); await settle(); }
    assert.equal(sent.at(-1).method, method);
    const timeout = timers.find(timer => timer.delay === 95000);
    timers.splice(timers.indexOf(timeout), 1);
    timeout.run(); await settle();
    assert.ok(retry(), method + ' timed out without scheduling a reconnect');
    await fire();
    assert.equal(sent.at(-1).method, 'app/connect');
  }
  await fail({ error: 'Auth fail' });
  assert.equal(retry(), undefined, 'A rejected key is not tried again');
});

test('Android preserves the companion startup failure across SSH channel closure', async () => {
  const sent = [], notices = [];
  const { bridge, window } = mobileBridge(sent);
  const receive = value => bridge.onmessage({ data: JSON.stringify(value) });
  const close = message => receive({ notification: { method: 'connection/closed', params: { message } } });
  window.agent.onNotification(message => notices.push(message.params.message));
  const settings = window.agent.settings();
  receive({ id: sent.at(-1).id, result: { configured: true } });
  await settings;

  const first = window.agent.connect();
  assert.equal(sent.at(-1).method, 'app/connect');
  const missing = 'SSH connected, but the Android companion relay is missing.';
  receive({ id: sent.at(-1).id, result: true });
  close(missing);
  close('The Android companion connection closed.');
  await assert.rejects(first, error => error.message === missing);
  assert.equal(sent.some(request => request.method === 'initialize'), false);
  assert.deepEqual(notices, [missing]);

  const retry = window.agent.connect();
  receive({ id: sent.at(-1).id, result: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.at(-1).method, 'initialize');
  receive({ id: sent.at(-1).id, error: 'Could not connect to the Codex daemon.' });
  await assert.rejects(retry, /Could not connect to the Codex daemon/);
  close('The Android companion connection closed.');
  assert.deepEqual(notices, [missing]);

  for (const closeBeforeRejection of [false, true]) {
    const interrupted = window.agent.connect();
    receive({ id: sent.at(-1).id, result: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent.at(-1).method, 'initialize');
    receive({ id: sent.at(-1).id, error: 'Already closed', deliveryUnknown: true });
    if (closeBeforeRejection) close(missing);
    await assert.rejects(interrupted, { message: closeBeforeRejection ? missing : 'Already closed' });
    if (!closeBeforeRejection) close(missing);
    close('The Android companion connection closed.');
  }
  assert.deepEqual(notices, [missing, missing, missing]);
});

test('leaving the phone app is no error, and a request that slept waits for its answer', async () => {
  const sent = [], notices = [], timers = [];
  let now = 0;
  const { bridge, window } = mobileBridge(sent, new Map(), { Date: { now: () => now }, setTimeout: (run, delay) => timers.push({ run, delay }), clearTimeout() {} });
  const receive = value => bridge.onmessage({ data: JSON.stringify(value) });
  window.agent.onNotification(message => notices.push(message));
  const settings = window.agent.settings();
  receive({ id: sent.at(-1).id, result: { configured: true } });
  await settings;
  const connecting = window.agent.connect();
  receive({ id: sent.at(-1).id, result: true });
  await new Promise(resolve => setImmediate(resolve));
  receive({ id: sent.at(-1).id, result: { machine: 'access:m1' } });
  await connecting;

  timers.length = 0;
  const slept = window.agent.rpc('thread/list', {});
  now = 600000; timers.at(-1).run();
  assert.deepEqual(timers.map(timer => timer.delay), [95000, 10000]);
  receive({ id: sent.at(-1).id, result: 'late' });
  assert.equal(await slept, 'late');
  const lost = window.agent.rpc('thread/list', {});
  now += 95000; timers.at(-1).run();
  await assert.rejects(lost, /did not respond/);

  window.pauseRemoteAndroid();
  assert.deepEqual(JSON.parse(JSON.stringify(notices.at(-1))), { method: 'connection/closed', params: { message: 'Paused. Reconnect to check for new messages.', paused: true } });
});

test('the phone app sends the first questions of last time together, and drops answers that news has made old', async () => {
  const machine = 'access:m1', storage = new Map(), settle = () => new Promise(resolve => setImmediate(resolve));
  const plain = value => JSON.parse(JSON.stringify(value));
  storage.set('android-last-draft:' + machine, JSON.stringify({ machine, kind: 'composer', threadId: 'one' }));
  const open = async () => {
    const sent = [], timers = [], { bridge, window } = mobileBridge(sent, storage, { setTimeout: (run, delay) => timers.push({ run, delay }), clearTimeout() {} });
    const receive = value => bridge.onmessage({ data: JSON.stringify(value) });
    const settings = window.agent.settings(); receive({ id: sent.at(-1).id, result: { configured: true } }); await settings;
    const connecting = window.agent.connect(); receive({ id: sent.at(-1).id, result: true }); await settle();
    sent.length = 0;
    receive({ id: 3, result: { machine } }); await connecting;
    const asked = () => sent.filter(entry => entry.method === 'rpc').map(entry => [entry.params.method, entry.params.params.threadId ?? null]);
    const reply = (method, result) => receive({ id: sent.find(entry => entry.params.method === method).id, ...result });
    return { agent: window.agent, sent, timers, receive, asked, reply };
  };
  const list = { limit: 50 }, turns = { threadId: 'one', sortDirection: 'desc', limit: 2 };
  const first = await open();
  assert.deepEqual(first.asked(), [], 'Nothing is known the first time');
  for (const [method, params] of [['model/list', { limit: 100 }], ['thread/list', list], ['thread/turns/list', turns],
    ['thread/turns/list', { ...turns, cursor: 'older' }], ['thread/turns/list', { ...turns, threadId: 'two' }], ['turn/start', { threadId: 'one' }]]) first.agent.rpc(method, params).catch(() => {});
  first.timers.find(timer => timer.delay === 25000).run();

  storage.set('android-last-draft:' + machine, JSON.stringify({ machine, kind: 'composer', threadId: 'three' }));
  const second = await open(), later = { ...turns, threadId: 'three' };
  assert.deepEqual(second.asked(), [['model/list', null], ['thread/list', null], ['thread/turns/list', 'three']], 'The last chat, no older pages, nothing that changes something');
  second.reply('model/list', { result: { data: ['m'] } });
  second.reply('thread/turns/list', { result: { data: ['t'] } });
  assert.deepEqual(plain(await second.agent.rpc('model/list', { limit: 100 })), { data: ['m'] });
  assert.equal(second.asked().length, 3, 'The waiting answer is used');
  void second.agent.rpc('model/list', { limit: 100 });
  assert.equal(second.asked().length, 4, 'and only once');
  second.receive({ notification: { method: 'item/completed', params: { threadId: 'three', item: {} } } });
  void second.agent.rpc('thread/turns/list', later);
  assert.equal(second.asked().length, 5, 'News about the chat makes its answer old');
  const threads = second.agent.rpc('thread/list', list);
  second.reply('thread/list', { error: 'Server busy.' }); await settle();
  assert.equal(second.asked().length, 6, 'A question that failed is asked again');
  second.receive({ id: second.sent.at(-1).id, result: { data: [] } });
  assert.deepEqual(plain(await threads), { data: [] });
});

test('Android drains a burst in order and abandons unsent requests on disconnect', async () => {
  const sent = [];
  const { bridge, window } = mobileBridge(sent);
  const rpc = method => window.agent.rpc(method, {});
  const reply = request => bridge.onmessage({ data: JSON.stringify({ id: request.id, result: request.id }) });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const reads = Array.from({ length: 40 }, () => rpc('thread/read'));
  const initial = sent.length;
  assert.ok(initial > 0 && initial < 24);
  for (let i = 0; i < reads.length; i++) {
    reply(sent[i]);
    await settle();
    assert.ok(sent.length - i - 1 <= initial);
  }
  assert.deepEqual(await Promise.all(reads), sent.map(request => request.id));
  const partial = rpc('turn/start');
  bridge.onmessage({ data: JSON.stringify({ id: sent.at(-1).id, error: 'Broken pipe', deliveryUnknown: true }) });
  await assert.rejects(partial, error => error.sendUnconfirmed === true);
  const sentBeforeDisconnect = sent.length;
  const sends = Array.from({ length: initial + 1 }, () => rpc('turn/start'));
  bridge.onmessage({ data: JSON.stringify({ notification: { method: 'connection/closed', params: { message: 'Disconnected' } } }) });
  const outcomes = await Promise.allSettled(sends);
  assert.ok(outcomes.slice(0, initial).every(call => call.status === 'rejected' && call.reason.sendUnconfirmed));
  assert.equal(outcomes.at(-1).reason.requestNotSent, true);
  assert.equal(outcomes.at(-1).reason.sendUnconfirmed, undefined);
  assert.equal(sent.length, sentBeforeDisconnect + initial);
});


test('Android waits for a free request slot when resending a reverted edit', async () => {
  const sent = [];
  const { bridge, window: { agent } } = mobileBridge(sent);
  const reply = request => bridge.onmessage({ data: JSON.stringify({ id: request.id, result: 'ok' }) });
  const reads = Array.from({ length: 12 }, () => agent.rpc('thread/read', {}));
  const params = { threadId: 'chat', input: [{ type: 'text', text: 'edited' }] };
  await assert.rejects(agent.rpc('turn/start', params), error => error.queueRequired);
  const edit = agent.rpc('turn/start', params, { editToken: 'lease' });
  assert.equal(sent.length, reads.length);
  reply(sent[0]);
  await reads[0];
  assert.equal(sent.length, reads.length + 1);
  assert.deepEqual(sent.at(-1).params, { method: 'turn/start', params, editToken: 'lease' });
  sent.slice(1).forEach(reply);
  await Promise.all(reads);
  assert.equal(await edit, 'ok');
});

test('Android stores queued images once and restores previews across restarts and legacy queues', async () => {
  const storage = new Map();
  const images = ['A', 'B'].map(name => ({ name, size: 300 * 1024, url: 'data:image/jpeg;base64,' + name.repeat(409600) }));
  const input = [{ type: 'text', text: 'Check' }, ...images.map(({ url }) => ({ type: 'image', url }))];
  const queue = { key: 'mobile:chat', messages: [{ images, input }, { images: [], input }, { images, input: [] }] };
  const agent = mobileBridge([], storage).window.agent;
  await agent.saveQueue(queue);
  const saved = JSON.parse(storage.get('android-queues'))[queue.key];
  assert.ok(JSON.stringify(saved.messages[0]).length < 830000);
  assert.ok(images[0].url);
  const restored = await mobileBridge([], storage).window.agent.queues();
  assert.deepEqual(JSON.parse(JSON.stringify(restored)), [queue]);
  storage.set('android-queues', JSON.stringify({ [queue.key]: queue }));
  assert.deepEqual(JSON.parse(JSON.stringify(await agent.queues())), [queue]);
});

test('pausing one queued Android send cancels it until it reaches the bridge', async () => {
  const sent = [];
  const { bridge, window } = mobileBridge(sent);
  const rpc = window.agent.rpc;
  const reply = (request, result = 'ok') => bridge.onmessage({ data: JSON.stringify({ id: request.id, result }) });
  const reads = Array.from({ length: 12 }, () => rpc('thread/read', {}));
  const paused = new AbortController(), other = new AbortController();
  const dropped = rpc('turn/start', { threadId: 'paused' }, { signal: paused.signal });
  const kept = rpc('turn/start', { threadId: 'other' }, { signal: other.signal });
  const rejected = assert.rejects(dropped, error => error === paused.signal.reason);
  paused.abort();
  await rejected;
  assert.equal(sent.length, reads.length);
  sent.slice().forEach(request => reply(request));
  await Promise.all(reads);
  assert.deepEqual(sent.filter(request => request.params.method === 'turn/start').map(request => request.params.params.threadId), ['other']);
  other.abort();
  reply(sent.at(-1), 'accepted');
  assert.equal(await kept, 'accepted');
});

test('Android validates the serialized UTF-8 byte limit before queuing a request', { timeout: 2000 }, async () => {
  const sent = [];
  const { bridge, window } = mobileBridge(sent);
  const send = text => window.agent.rpc('turn/start', { text });
  const empty = { id: 1, method: 'rpc', params: { method: 'turn/start', params: { text: '' } } };
  const room = 1024 * 1024 - Buffer.byteLength(JSON.stringify(empty));
  const text = 'é'.repeat(Math.floor(room / 2)) + 'a'.repeat(room % 2);
  const accepted = send(text);
  assert.equal(Buffer.byteLength(JSON.stringify(sent[0])), 1024 * 1024);
  bridge.onmessage({ data: JSON.stringify({ id: 1, result: 'accepted' }) });
  assert.equal(await accepted, 'accepted');

  const reads = Array.from({ length: 12 }, () => window.agent.rpc('thread/read', {}));
  try {
    for (const oversized of [text + 'é', 'x'.repeat(1024 * 1024)]) {
      await assert.rejects(send(oversized), error => error.requestNotSent && /1 MiB/.test(error.message));
    }
    assert.equal(sent.length, 13);
  } finally {
    bridge.onmessage({ data: JSON.stringify({ notification: { method: 'connection/closed', params: { message: 'Disconnected' } } }) });
    await Promise.allSettled(reads);
  }
});

async function until(ready, description) {
  for (let i = 0; !ready() && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(ready(), description);
}

test('Android schedules retain compact retry IDs and skip oversized requests', { timeout: 3000 }, async () => {
  const journal = 'android-schedule-requests';
  const machine = 'test-server';
  const message = { thread: { id: 'thread' }, input: [{ type: 'text', text: 'previous pending message' }] };
  const legacyKey = JSON.stringify([machine, 'thread', 1, message.input, null]);
  const storage = new Map([[journal, JSON.stringify([{ key: legacyKey, id: 'previous-id' }])]]);
  const sent = [];
  const { bridge, window } = mobileBridge(sent, storage);
  const takeRequest = async method => {
    await until(() => sent.length, 'Expected bridge request ' + method);
    const call = sent.shift();
    assert.equal(call.method, method);
    return call;
  };
  const respond = (call, fields) => bridge.onmessage({ data: JSON.stringify({ id: call.id, ...fields }) });
  const settings = window.agent.settings();
  respond(await takeRequest('app/settings'), { result: { configured: true } });
  await settings;
  const connection = window.agent.connect();
  respond(await takeRequest('app/connect'), { result: true });
  respond(await takeRequest('initialize'), { result: { machine } });
  await connection;

  await until(() => /^[0-9a-f]{64}$/.test(JSON.parse(storage.get(journal))[0].key), 'Legacy retry record was not compacted');
  const first = window.agent.scheduleMessage(message, 1);
  const replay = await takeRequest('scheduleCreate');
  assert.equal(replay.params.id, 'previous-id');
  respond(replay, { result: { id: 'previous-id' } });
  await first;

  const short = { ...message, input: [{ type: 'text', text: 'private prompt' }] };
  const scheduling = window.agent.scheduleMessage(short, 2);
  const scheduled = await takeRequest('scheduleCreate');
  const entries = JSON.parse(storage.get(journal));
  assert.equal(entries.length, 1);
  assert.match(entries[0].key, /^[0-9a-f]{64}$/);
  assert.equal(entries[0].id, scheduled.params.id);
  respond(scheduled, { error: 'Timed out' });
  await assert.rejects(scheduling, /Timed out/);
  for (const text of ['x'.repeat(1024 * 1024), '界'.repeat(360000)]) {
    await assert.rejects(window.agent.scheduleMessage({ ...short, input: [{ text }] }, 2), err => err.requestNotSent === true);
    assert.deepEqual(JSON.parse(storage.get(journal)), entries);
    assert.equal(sent.length, 0);
  }
  const rejectSchedule = async (payload, error) => {
    const attempt = window.agent.scheduleMessage(payload, 2);
    const call = await takeRequest('scheduleCreate');
    respond(call, error);
    await assert.rejects(attempt);
    return call.params.id;
  };
  for (let i = 0; i < 100; i++) {
    await rejectSchedule({ ...short, input: [{ text: 'Rejected ' + i }] }, { error: 'Server busy', requestNotSent: true });
  }
  assert.deepEqual(JSON.parse(storage.get(journal)), entries);
  assert.equal(await rejectSchedule(short, { error: 'Server busy', requestNotSent: true }), scheduled.params.id);
  assert.deepEqual(JSON.parse(storage.get(journal)), entries);

  // Older entries may all have been accepted before their connections dropped.
  const unresolved = Array.from({ length: 99 }, (_, i) => ({ key: String(i).padStart(64, '0'), id: randomUUID() }));
  storage.set(journal, JSON.stringify([...entries, ...unresolved]));
  await rejectSchedule({ ...short, input: [{ text: 'One more' }] }, { error: 'Disconnected', deliveryUnknown: true });
  assert.equal(JSON.parse(storage.get(journal)).length, 101);
  const retry = window.agent.scheduleMessage(short, 2);
  const retried = await takeRequest('scheduleCreate');
  assert.equal(retried.params.id, scheduled.params.id);
  respond(retried, { result: { id: scheduled.params.id } });
  await retry;
  const remaining = JSON.parse(storage.get(journal));
  assert.equal(remaining.length, 100);
  assert.deepEqual(remaining.slice(0, 99), unresolved);
  assert.ok(remaining.every(entry => entry.id !== scheduled.params.id));
});

test('Android retry after acknowledgement and restart uses the queued draft identity', async () => {
  const storage = new Map(), machine = 'access:schedule-review';
  const thread = { id: 'queued-chat', cwd: '/work' };
  const message = { draftId: randomUUID(), machine, thread, text: 'Original', input: [{ type: 'text', text: 'Original' }] };
  const queue = { key: `${machine}:${thread.id}`, machine, thread, paused: true, messages: [message] };
  async function connect(confirm = () => false, scheduleDraftMatching = true) {
    const sent = [];
    const { bridge, window } = mobileBridge(sent, storage);
    window.confirm = confirm;
    const { agent } = window;
    const take = async method => {
      for (let attempt = 0; !sent.length && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 5));
      const call = sent.shift();
      assert.equal(call?.method, method);
      return call;
    };
    const respond = (call, result) => bridge.onmessage({ data: JSON.stringify({ id: call.id, result }) });
    const settings = agent.settings();
    respond(await take('app/settings'), { configured: true });
    await settings;
    const connected = agent.connect();
    respond(await take('app/connect'), true);
    respond(await take('initialize'), { machine, scheduleDraftMatching });
    await connected;
    return { agent, take, respond };
  }

  for (const olderId of [null, randomUUID()]) {
    const journal = 'android-schedule-requests';
    const key = JSON.stringify([machine, thread.id, 2, message.input, null]);
    if (olderId) storage.set(journal, JSON.stringify([{ key, id: olderId }]));
    let approveSeparate = false;
    const first = await connect(() => approveSeparate);
    await first.agent.saveQueue(queue);
    const editedLegacyDraft = { ...message, text: 'Edited before the first retry', input: [{ type: 'text', text: 'Edited before the first retry' }], scheduleHours: 2 };
    const older = await connect(() => false, false);
    await assert.rejects(older.agent.scheduleMessage(editedLegacyDraft, 2), /Update the Android companion/);
    if (olderId) {
      const updatedRetry = first.agent.scheduleMessage(editedLegacyDraft, 2);
      const updatedRequest = await first.take('scheduleCreate');
      assert.equal(updatedRequest.params.message.draftId, message.draftId);
      first.respond(updatedRequest, { id: olderId, status: 'pending', message });
      await assert.rejects(updatedRetry, /already exists for this draft/);
      assert.equal(JSON.parse(storage.get(journal))[0].id, olderId);

      const separate = { ...message, draftId: randomUUID() };
      const uncertain = first.agent.scheduleMessage(separate, 2);
      first.respond(await first.take('scheduleIdentity'), null);
      await assert.rejects(uncertain, /Your draft was kept/);
      assert.equal(JSON.parse(storage.get(journal))[0].id, olderId);

      const distinct = first.agent.scheduleMessage(separate, 2);
      first.respond(await first.take('scheduleIdentity'), { matches: false });
      const created = await first.take('scheduleCreate');
      assert.equal(created.params.id, separate.draftId);
      first.respond(created, { id: separate.draftId, status: 'pending', message: separate });
      await distinct;
      assert.equal(JSON.parse(storage.get(journal))[0].id, olderId);

      const approved = { ...separate, draftId: randomUUID() };
      approveSeparate = true;
      const confirmed = first.agent.scheduleMessage(approved, 2);
      first.respond(await first.take('scheduleIdentity'), null);
      const separateRequest = await first.take('scheduleCreate');
      assert.equal(separateRequest.params.id, approved.draftId);
      first.respond(separateRequest, { id: approved.draftId, status: 'pending', message: approved });
      await confirmed;
      assert.equal(JSON.parse(storage.get(journal))[0].id, olderId);
    }
    const original = first.agent.scheduleMessage(message, 2);
    if (olderId) {
      const lookup = await first.take('scheduleIdentity');
      assert.equal(lookup.params.id, olderId);
      first.respond(lookup, { matches: true });
    }
    const scheduled = await first.take('scheduleCreate');
    assert.equal(scheduled.params.id, olderId ?? message.draftId);
    const accepted = { id: scheduled.params.id, status: 'pending', message };
    first.respond(scheduled, accepted);
    await original;

    const reopened = await connect();
    const [restored] = await reopened.agent.queues();
    const retry = reopened.agent.scheduleMessage(restored.messages[0], 2);
    const request = await reopened.take('scheduleCreate');
    assert.equal(request.params.id, scheduled.params.id);
    reopened.respond(request, accepted);
    await retry;

    const edit = { ...message, text: 'Edited', input: [{ type: 'text', text: 'Edited' }] };
    const editing = reopened.agent.scheduleMessage(edit, 2);
    const edited = await reopened.take('scheduleCreate');
    assert.equal(edited.params.id, scheduled.params.id);
    reopened.respond(edited, accepted);
    await assert.rejects(editing, /already exists for this draft/);
    await reopened.agent.saveQueue({ ...queue, messages: [] });
    assert.equal(JSON.parse(storage.get(journal) || '[]').length, 0);
  }
});

test('mobile notes and finished markers are shared and stale note edits fail', async t => {
  const f = await fixture(t), phone = await f.connect(), other = await f.connect();
  const { machine, sharedMarkers } = await phone.rpc('initialize', { protocol: 1 });
  assert.equal(sharedMarkers, true);
  await other.rpc('initialize', { protocol: 1 });
  const target = { machine, threadId: f.thread.id };
  const note = (expected, text) => phone.rpc('savePreferences', { patch: { conversationNote: { ...target, expected, text } } });
  const finish = finished => phone.rpc('savePreferences', { patch: { finishedThread: { ...target, finished } } });
  await note('', '  Follow up  ');
  await finish(true);
  const saved = (await other.rpc('metadata')).preferences;
  assert.deepEqual(saved.conversationNotes[machine], { chat: 'Follow up' });
  assert.deepEqual(saved.finishedThreads[machine], ['chat']);
  await assert.rejects(note('', 'Stale'), /changed/);
  await note('Follow up', '');
  await finish(false);
  const cleared = (await other.rpc('metadata')).preferences;
  assert.deepEqual(cleared.conversationNotes[machine], {});
  assert.deepEqual(cleared.finishedThreads[machine], []);
});

test('Android seeds legacy phone markers once, preserving shared edits and deletions', async t => {
  const f = await fixture(t), phone = await f.connect(), other = await f.connect();
  const { machine } = await other.rpc('initialize', { protocol: 1 });
  const save = patch => other.rpc('savePreferences', { patch });
  await save({ conversationNote: { machine, threadId: 'changed', text: 'Desktop', expected: '' } });
  await save({ finishedThread: { machine, threadId: 'cleared', finished: false } });
  const storage = new Map([['android-preferences', JSON.stringify({
    conversationNotes: { [machine]: { chat: 'Phone', changed: 'Old', blank: '' }, elsewhere: { other: 'Private' } },
    finishedThreads: { [machine]: ['cleared', 'chat'] }
  })]]);
  const { bridge, window: { agent } } = mobileBridge([], storage);
  let seeds = 0;
  bridge.postMessage = async line => {
    const { id, method, params } = JSON.parse(line);
    if (method === 'seedMarkers') seeds++;
    const result = method === 'app/settings' ? { configured: true } : method === 'app/connect' ? true : await phone.rpc(method, params);
    bridge.onmessage({ data: JSON.stringify({ id, result }) });
  };
  await agent.settings();
  await agent.connect();
  await Promise.all([agent.preferences(), agent.pins()]);
  await agent.preferences();
  assert.equal(seeds, 1);
  const saved = (await other.rpc('metadata')).preferences;
  assert.deepEqual(saved.conversationNotes[machine], { chat: 'Phone', changed: 'Desktop' });
  assert.deepEqual(saved.finishedThreads[machine], ['chat']);
  await assert.rejects(phone.rpc('seedMarkers', { machine, markers: [{ kind: 'pin', id: 'chat', value: true }] }), /Invalid mobile marker/);
});

test('mobile edit uses the same live lease to revert and resend, including across competing devices', async t => {
  const f = await fixture(t), phone = await f.connect(), other = await f.connect();
  const hello = await phone.rpc('initialize', { protocol: 1 });
  await other.rpc('initialize', { protocol: 1 });
  assert.ok(hello.agents[0].methods.includes('thread/revert'));
  const threadId = f.thread.id;
  const editToken = await phone.rpc('editLock', { threadId });
  const revert = { method: 'thread/revert', params: { threadId, beforeTurnId: 'old' }, editToken };
  const send = { method: 'turn/start', params: { threadId, input: [{ type: 'text', text: 'Updated' }] } };
  await assert.rejects(other.rpc('rpc', revert), /editor/);
  await assert.rejects(phone.rpc('rpc', { ...revert, editToken: undefined }), /editor/);
  await phone.rpc('rpc', revert);
  await assert.rejects(other.rpc('rpc', send), /editing/);
  await phone.rpc('rpc', { ...send, editToken });
  await phone.rpc('editLock', { threadId, token: editToken });
  await assert.rejects(phone.rpc('rpc', revert), /editor/);
  assert.equal(f.turns.length, 1);
});

test('mobile resets require confirmation and refresh the available credits before consuming one', async t => {
  const f = await fixture(t), phone = await f.connect();
  const { machine } = await phone.rpc('initialize', { protocol: 1 });
  await assert.rejects(phone.rpc('rpc', { method: 'account/rateLimitResetCredit/consume', params: {} }), /Unsupported/);
  await assert.rejects(phone.rpc('usageReset', { machine, creditId: 'valid' }), /Confirm/);
  assert.equal(await phone.rpc('usageReset', { machine, creditId: 'expired', confirmed: true }), 'noCredit');
  assert.equal(await phone.rpc('usageReset', { machine, creditId: 'valid', confirmed: true }), 'reset');
  assert.deepEqual(f.calls.map(([method]) => method), ['account/rateLimits/read', 'account/rateLimits/read', 'account/rateLimitResetCredit/consume']);
  assert.equal(f.calls.at(-1)[1].creditId, 'valid');
  assert.ok(f.calls.at(-1)[1].idempotencyKey);
});

test('Android uses native OpenRouter, preserves renames, supports workflows, shortcuts, images and reset cancellation', async () => {
  const sent = [], { bridge, window } = mobileBridge(sent), agent = window.agent;
  const reply = async (method, result) => {
    await until(() => sent.length, 'Expected bridge request ' + method);
    const call = sent.shift();
    assert.equal(call?.method, method);
    bridge.onmessage({ data: JSON.stringify({ id: call.id, result }) });
    return call.params;
  };
  assert.equal(agent.title, undefined);
  const settings = agent.settings();
  await reply('app/settings', { configured: true, router: true });
  await settings;
  const connected = agent.connect(), machine = 'access:fixture';
  await reply('app/connect', true);
  await reply('initialize', { machine, usageReset: true, recurringSchedules: true });
  await connected;
  const sendNow = agent.sendScheduledTaskNow('series', 0);
  assert.deepEqual(await reply('scheduleRunNow', null), { id: 'series', expectedRun: 0 });
  await sendNow;
  const edit = agent.rpc('thread/edit', {}, { editToken: 'lease' });
  bridge.onmessage({ data: JSON.stringify({ id: sent.shift().id, error: 'ZCode disconnected.' }) });
  await assert.rejects(edit, { sendUnconfirmed: true });
  const result = content => ({ status: 200, data: { choices: [{ message: { content } }] } });
  for (const manual of [false, true]) {
    const title = agent.title('chat', 'Explain the crash');
    assert.equal((await reply('rpc', { thread: {} })).method, 'thread/read');
    const request = await reply('app/router', result('Investigate app crash'));
    assert.deepEqual(Object.keys(request), ['body']);
    assert.equal(JSON.parse(request.body).messages.at(-1).content, 'Explain the crash');
    await reply('app/router', result('SAME'));
    await reply('rpc', { thread: manual ? { name: 'Manual' } : {} });
    if (!manual) assert.equal((await reply('rpc', {})).params.name, 'Investigate app crash');
    assert.equal(await title, manual ? 'Manual' : 'Investigate app crash');
  }
  const verdict = agent.workflowVerdict('Clean review', 'A bug', { prompt: 'Check' }, 'test');
  await reply('app/router', result('CONTINUE'));
  assert.equal(await verdict, 'CONTINUE');
  const cancelled = agent.workflowVerdict('Clean review', 'Another bug', { prompt: 'Check' }, 'stop');
  const pending = sent.shift();
  assert.equal(pending.method, 'app/router');
  agent.cancelWorkflowCheck('stop');
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.deepEqual((await reply('app/cancelRouter', null)), { id: pending.id });
  bridge.onmessage({ data: JSON.stringify({ id: pending.id, result: result('CONTINUE') }) });
  assert.equal(sent.length, 0);
  const flow = { id: 'flow', label: 'Review', prompt: 'Review changes', mode: 'fill', workflow: { steps: ['Fix'], maxIterations: 50, condition: 'Clean' } };
  const save = agent.exportShortcuts([flow]);
  const file = (await reply('app/export', true)).text;
  assert.equal(await save, true);
  const load = agent.importShortcuts([]);
  await reply('app/import', file);
  const imported = await load;
  assert.equal(imported[0].workflow.maxIterations, 50);
  assert.notEqual(imported[0].id, flow.id);
  const duplicate = agent.importShortcuts([flow]);
  await reply('app/import', file);
  assert.equal((await duplicate).length, 0);
  window.confirm = () => false;
  assert.equal(await agent.useUsageReset({ machine, creditId: 'valid', provider: 'codex' }), 'cancelled');
  assert.equal(sent.length, 0);
  window.confirm = text => text.includes('ZCode');
  const reset = agent.useUsageReset({ machine, provider: 'zcode', model: 'agent:zcode:model:z', creditId: 'card' });
  assert.deepEqual(await reply('usageReset', 'reset'), { machine, provider: 'zcode', model: 'agent:zcode:model:z', creditId: 'card', confirmed: true });
  assert.equal(await reset, 'reset');
  const pick = agent.pickImage();
  await reply('app/image', { name: 'Photo.jpg', size: 2, url: 'data:image/jpeg;base64,YWI=' });
  const image = await pick;
  const message = { thread: { id: 'chat' }, images: [image], input: [{ type: 'image', url: image.url }], repeatHours: 24 };
  const schedule = agent.scheduleMessage(message, 1);
  const { message: wire } = await reply('scheduleCreate', { id: 'saved' });
  assert.equal(wire.images[0].url, undefined);
  assert.equal(wire.input[0].url, image.url);
  assert.equal(wire.repeatHours, 24);
  await schedule;
});

test('Android recurring Send now keeps the next run and attached image after editing', { timeout: 10000 }, async t => {
  const f = await fixture(t, true);
  const phone = await f.connect();
  const { machine, recurringSchedules } = await phone.rpc('initialize', { protocol: 1 });
  assert.equal(recurringSchedules, true);
  const id = randomUUID(), threadId = f.thread.id, url = 'data:image/jpeg;base64,YWI=';
  const message = {
    draftId: id, machine, thread: f.thread, text: 'Review', repeatHours: 24,
    images: [{ name: 'Photo.jpg', size: 2 }], input: [{ type: 'text', text: 'Review' }, { type: 'image', url }],
    mode: 'default', access: { sandbox: 'read-only', approvalPolicy: 'never' },
    turnSettings: { threadId, cwd: f.thread.cwd, approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' } }
  };
  const task = await phone.rpc('scheduleCreate', { id, message, hours: 1 });
  assert.equal(task.repeatHours, 24);
  const token = await phone.rpc('editLock', { threadId });
  await phone.rpc('scheduleEdit', { id, token, patch: { text: 'Recheck', runAt: task.runAt, repeatHours: 12 } });
  await phone.rpc('editLock', { threadId, token });
  await phone.rpc('scheduleRunNow', { id, expectedRun: 0 });
  await f.companion.tick();
  await f.companion.tick();
  assert.equal(f.turns.length, 1);
  const input = f.calls.find(([method]) => method === 'turn/start')[1].input;
  assert.equal(input[0].text, 'Recheck');
  assert.equal(input[1].url, url);
  const [next] = await phone.rpc('schedules');
  assert.equal(next.status, 'pending');
  assert.equal(next.repeatHours, 12);
  assert.equal(next.completedRuns, 1);
  await assert.rejects(phone.rpc('scheduleRunNow', { id, expectedRun: 0 }), /already sent/);
  assert.equal((await phone.rpc('schedules'))[0].runAt, next.runAt);
});
