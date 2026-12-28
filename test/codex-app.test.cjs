const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { CodexApp, CodexAppPool, serverConnection } = require('../android/companion/codex-app.cjs');

const until = async (check, message) => {
  for (let attempt = 0; attempt < 200; attempt++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.fail(message);
};

function saveApp(home, changes = {}) {
  const db = new DatabaseSync(path.join(home, '.codex-global-state.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key)) WITHOUT ROWID');
  const save = db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?, ?)');
  const global = {
    'local-projects': {
      weather: { id: 'weather', name: 'Weather', rootPaths: ['/work/weather'] },
      notes: { id: 'notes', name: 'Notes', rootPaths: ['/work/notes'] }
    },
    'remote-projects': [
      { id: 'shop', label: 'Shop', hostId: 'host-shop', remotePath: '/srv/shop' },
      { id: 'mail', label: 'Mail', hostId: 'host-mail', remotePath: '/srv/mail' }
    ],
    'codex-managed-remote-connections': [
      { hostId: 'host-shop', displayName: 'Shop server', alias: 'shop-server', hostname: null, sshPort: null, identity: null },
      { hostId: 'host-mail', displayName: 'Mail server', alias: null, hostname: 'mail@192.0.2.4', sshPort: 2222, identity: '~/.ssh/mail' }
    ],
    'app-server-project-id-by-legacy-project-id-by-host': { ['local:' + home]: { weather: 'native-weather', notes: 'native-notes' }, 'local:/elsewhere': { weather: 'wrong' } },
    'pinned-project-ids': ['weather', 'shop'],
    'project-order': ['mail', 'notes', 'weather', 'shop'],
    'thread-project-assignments': {
      forecast: { projectKind: 'local', projectId: 'weather' }, order: { projectKind: 'remote', projectId: 'shop', hostId: 'host-shop' }
    },
    'thread-project-membership-host-ids': { order: 'host-shop', older: 'host-shop', letter: 'host-mail' },
    ...changes
  };
  for (const [key, value] of Object.entries(global)) save.run('global', key, JSON.stringify(value));
  save.run('electron-owner-atoms:someone', 'unified-sidebar-pinned-order-v1', JSON.stringify(['codex:project:shop']));
  save.run('electron-owner-atoms:someone', 'sidebar-project-expanded-v1-codex:notes', 'false');
  db.close();
}

class Codex extends EventEmitter {
  constructor(name, threads, failure) { super(); Object.assign(this, { name, threads, failure, calls: [], ready: false }); }
  async connect() { if (this.failure) throw new Error(this.failure); this.ready = true; }
  disconnect() { this.ready = false; }
  async respond(id, result) { this.answer = { id, result }; }
  async call(method, params) {
    this.calls.push([method, params]);
    if (method === 'project/list') return { data: [{ id: 'native-weather', name: 'Old name', roots: [], createdAt: 5 }, { id: 'from-phone', name: 'From phone', roots: [{ path: '/work/phone' }] }], nextCursor: null };
    if (method === 'thread/list') {
      const rows = this.threads.filter(thread => !params.searchTerm || thread.name.includes(params.searchTerm)).sort((a, b) => b.updatedAt - a.updatedAt);
      const start = Number(params.cursor || 0), end = start + params.limit;
      return { data: rows.slice(start, end), nextCursor: end < rows.length ? String(end) : null };
    }
    if (method === 'thread/start') { const thread = { id: `new-${this.name}`, name: 'New', cwd: params.cwd, projectId: params.projectId || null, updatedAt: 900 }; this.threads.push(thread); return { thread }; }
    const thread = this.threads.find(entry => entry.id === params.threadId);
    if (!thread && params.threadId) throw new Error(`Unknown conversation on ${this.name}.`);
    if (method === 'thread/metadata/update') { thread.projectId = params.projectId || null; return { thread }; }
    if (method === 'turn/start') return { turn: { id: 'turn', status: 'inProgress' } };
    return thread ? { thread } : { data: [] };
  }
}

async function fixture(t, { changes, mailFailure = 'ssh: connect to host mail port 22: Connection refused' } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-codex-app-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  if (changes !== null) saveApp(home, changes);
  const local = new Codex('local', [
    { id: 'forecast', name: 'Forecast tests', projectId: null, updatedAt: 30 }, { id: 'loose', name: 'Loose idea', projectId: null, updatedAt: 40 },
    { id: 'phone', name: 'Phone', projectId: 'from-phone', updatedAt: 10 }
  ]);
  const servers = { 'host-shop': new Codex('shop', [{ id: 'order', name: 'Order tests', projectId: 'unrelated', updatedAt: 50 }, { id: 'older', name: 'Older', projectId: null, updatedAt: 5 }]), 'host-mail': new Codex('mail', [], mailFailure) };
  const app = new CodexApp({ home, file: path.join(home, 'phone/projects.json'), log: message => assert.fail(message) });
  const open = () => {
    const pool = new CodexAppPool(app, create => create ? create() : local, details => servers[details.id]);
    pool.events = []; pool.on('notification', message => pool.events.push(message));
    t.after(() => pool.disconnect());
    return pool;
  };
  const pool = open();
  await pool.connect({});
  const status = async id => (await pool.call('project/list')).data.find(project => project.id === id)?.serverStatus;
  if (changes !== null) await until(async () => await status('shop') === 'connected' && await status('mail') === 'offline', 'The servers did not settle.');
  const ids = async projectId => (await pool.call('thread/list', { projectId, limit: 50, sortKey: 'updated_at' })).data.map(thread => thread.id);
  return { home, app, local, servers, pool, open, ids };
}

test('without the Codex app every request reaches Codex unchanged', async t => {
  const f = await fixture(t, { changes: null });
  const params = { projectId: null, limit: 2 };
  assert.deepEqual((await f.pool.call('thread/list', params)).data.map(thread => thread.id), ['loose', 'forecast']);
  assert.equal(f.local.calls.at(-1)[1], params);
  assert.equal(f.servers['host-shop'].calls.length, 0);
});

test('projects follow the Codex app: pins first, its order, folded state and server status', async t => {
  const f = await fixture(t);
  const { data } = await f.pool.call('project/list');
  assert.deepEqual(data.map(({ id, name, pinned, server }) => [id, name, pinned, server]), [
    ['shop', 'Shop', true, 'Shop server'], ['native-weather', 'Weather', true, undefined],
    ['mail', 'Mail', false, 'Mail server'], ['native-notes', 'Notes', false, undefined], ['from-phone', 'From phone', false, undefined]
  ]);
  assert.deepEqual(data.map(project => Boolean(project.collapsed)), [false, false, false, true, false]);
  assert.match(data[2].serverError, /^Could not reach Mail server\. .*Connection refused$/);
  assert.deepEqual(data[0].roots, [{ path: '/srv/shop' }]);
});

test('conversations appear in their project, wherever they live', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.ids('native-weather'), ['forecast']);
  assert.deepEqual(await f.ids('shop'), ['order']);
  assert.deepEqual(await f.ids('mail'), []);
  assert.deepEqual(await f.ids('from-phone'), ['phone']);
  assert.deepEqual(await f.ids(null), ['loose', 'older']);
  const first = await f.pool.call('thread/list', { limit: 2, sortKey: 'updated_at' });
  const second = await f.pool.call('thread/list', { limit: 2, sortKey: 'updated_at', cursor: first.nextCursor });
  assert.deepEqual([...first.data, ...second.data].map(thread => thread.id), ['order', 'loose', 'forecast', 'phone']);
  assert.deepEqual((await f.pool.call('thread/list', { searchTerm: 'tests', limit: 50 })).data.map(thread => [thread.id, thread.projectId]), [['order', 'shop'], ['forecast', 'native-weather']]);
});

test('a conversation on a server is read, answered and approved there', async t => {
  const f = await fixture(t), shop = f.servers['host-shop'];
  const { thread } = await f.pool.call('thread/resume', { threadId: 'order' });
  assert.deepEqual([thread.projectId, thread.server], ['shop', 'Shop server']);
  assert.equal('server' in (await f.pool.call('thread/resume', { threadId: 'loose' })).thread, false);
  await f.pool.call('turn/start', { threadId: 'order', input: [] });
  assert.equal(shop.calls.at(-1)[0], 'turn/start');
  assert.ok(!f.local.calls.some(([, params]) => params?.threadId === 'order'));
  await until(() => !f.pool.update, 'The first update is still waiting.');
  f.pool.events.length = 0;
  f.local.emit('notification', { id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 'forecast' } });
  shop.emit('notification', { id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 'order' } });
  shop.emit('notification', { method: 'account/rateLimits/updated', params: { rateLimits: {} } });
  assert.equal(f.pool.events.length, 2);
  const [here, there] = f.pool.events.map(message => message.id);
  assert.equal(here, 7); assert.notEqual(there, 7);
  await f.pool.respond(there, { decision: 'accept' });
  assert.deepEqual(shop.answer, { id: 7, result: { decision: 'accept' } });
  assert.equal(f.local.answer, undefined);
  shop.emit('notification', { method: 'serverRequest/resolved', params: { threadId: 'order', requestId: 7 } });
  assert.equal(f.pool.events.at(-1).params.requestId, there);
});

test('losing a server keeps the phone connected and its list visible', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.ids('shop'), ['order']);
  await until(() => !f.pool.update, 'The first update is still waiting.');
  f.pool.events.length = 0;
  f.servers['host-shop'].emit('notification', { method: 'connection/closed', params: { message: 'Broken pipe' } });
  await until(() => f.pool.events.length, 'The phone was not told.');
  assert.deepEqual(f.pool.events.map(message => message.method), ['project/changed']);
  const project = (await f.pool.call('project/list')).data[0];
  assert.equal(project.serverStatus, 'offline'); assert.match(project.serverError, /Broken pipe/);
  assert.deepEqual(await f.ids('shop'), ['order']);
  // Using a conversation reconnects to its server.
  await f.pool.call('turn/start', { threadId: 'order' });
  assert.equal((await f.pool.call('project/list')).data[0].serverStatus, 'connected');
  await assert.rejects(f.pool.call('thread/read', { threadId: 'letter' }), /^Error: Could not reach Mail server\. .*Connection refused$/);
});

test('new and moved conversations stay in their project until the Codex app changes them', async t => {
  const f = await fixture(t), shop = f.servers['host-shop'];
  assert.equal((await f.pool.call('thread/start', { cwd: '/srv/shop', projectId: 'shop' })).thread.projectId, 'shop');
  assert.equal('projectId' in shop.calls.at(-1)[1], false);
  await f.pool.call('thread/start', { cwd: '/work/weather', projectId: 'native-weather' });
  assert.equal(f.local.calls.at(-1)[1].projectId, 'native-weather');
  assert.deepEqual(await f.ids('shop'), ['new-shop', 'order']);
  assert.deepEqual(await f.ids('native-weather'), ['new-local', 'forecast']);
  await f.pool.call('thread/metadata/update', { threadId: 'forecast', projectId: 'native-notes' });
  await f.pool.call('thread/metadata/update', { threadId: 'order', projectId: '' });
  assert.ok(!shop.calls.some(([method]) => method === 'thread/metadata/update'));
  await assert.rejects(f.pool.call('thread/metadata/update', { threadId: 'forecast', projectId: 'shop' }), /same computer/);
  assert.deepEqual(await f.ids('native-notes'), ['forecast']);
  assert.deepEqual(await f.ids('shop'), ['new-shop']);

  const restarted = new CodexApp({ home: f.home, file: f.app.file });
  assert.equal(restarted.projectId(restarted.read(), { id: 'forecast' }, null), 'native-notes');
  saveApp(f.home, { 'thread-project-assignments': { order: { projectKind: 'remote', projectId: 'shop' } } });
  f.app.readAt = 0;
  assert.equal(f.app.projectId(f.app.read(), { id: 'forecast', projectId: null }, null), null);
});

test('later refreshes ask for little and still notice new, renamed and removed conversations', async t => {
  const f = await fixture(t);
  for (let index = 0; index < 150; index++) f.local.threads.push({ id: `old-${index}`, name: 'Old', projectId: null, updatedAt: index / 1000 });
  f.app.catalog(null).completeAt = 0; f.app.changed(null);
  assert.equal((await f.pool.call('thread/list', { projectId: null, limit: 500 })).data.length, 152);
  f.local.calls.length = 0; f.app.changed(null);
  await f.ids(null);
  assert.deepEqual(f.local.calls.map(([method, params]) => [method, params.limit]), [['thread/list', 10]]);
  f.local.threads.push({ id: 'fresh', name: 'Fresh', projectId: null, updatedAt: 99 });
  f.local.emit('notification', { method: 'thread/started', params: { thread: { id: 'fresh' } } });
  assert.equal((await f.ids(null))[0], 'fresh');
});

test('a server connection attaches to the running Codex and never starts one', async () => {
  const launches = [];
  const spawn = (command, args) => { launches.push([command, args]); throw new Error('stop'); };
  for (const server of [{ target: 'shop-server', port: null, key: '' }, { target: 'mail@192.0.2.4', port: 2222, key: '~/.ssh/mail' }]) {
    await assert.rejects(serverConnection(server, spawn).connect(), /stop/);
  }
  const [first, second] = launches.map(([, args]) => args);
  assert.ok(first.includes('BatchMode=yes') && first.includes('StrictHostKeyChecking=yes') && !first.includes('-p') && !first.includes('-i'));
  assert.equal(first.at(-2), 'shop-server');
  assert.match(first.at(-1), /exec codex app-server proxy'$/); assert.doesNotMatch(first.at(-1), /daemon|install\b/);
  assert.deepEqual([second[second.indexOf('-p') + 1], second[second.indexOf('-i') + 1], second.at(-2)], ['2222', '~/.ssh/mail', 'mail@192.0.2.4']);
  assert.throws(() => serverConnection({ target: '' }), /no SSH address/);
});
