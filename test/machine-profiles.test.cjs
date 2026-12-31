const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MachineProfiles } = require('../machine-profiles.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-machines-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return new MachineProfiles(root);
}
const ssh = { mode: 'ssh', host: 'user@studio', port: '2222', cwd: '/project' };

test('primary keeps existing data and secondary settings survive restart and re-adding', t => {
  const store = fixture(t);
  assert.deepEqual(store.list(), [{ id: 'primary', name: '', autoConnect: true }]);
  assert.equal(store.directory('primary'), store.root);
  fs.writeFileSync(path.join(store.root, 'preferences.json'), JSON.stringify({ theme: 'dark', completionSound: false, activeRuns: { local: {} } }));
  const [, second] = store.update({ action: 'add', options: ssh, name: ' Studio ', autoConnect: false });
  assert.equal(second.name, 'Studio');
  const directory = store.directory(second.id);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'connection.json'))).port, 2222);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'preferences.json'))), { theme: 'dark', startupProjects: {}, completionSound: false });
  fs.writeFileSync(path.join(directory, 'draft'), 'saved');
  const reopened = new MachineProfiles(store.root);
  assert.deepEqual(reopened.list(), store.list());
  reopened.update({ action: 'edit', id: second.id, name: 'Office' });
  assert.deepEqual(reopened.list()[1], { ...second, name: 'Office' });
  assert.equal(reopened.update({ action: 'remove', id: second.id }).length, 1);
  const restored = new MachineProfiles(store.root).update({ action: 'add', options: ssh });
  assert.equal(restored[1].id, second.id);
  assert.equal(fs.readFileSync(path.join(directory, 'draft'), 'utf8'), 'saved');
});

test('duplicate endpoint checks include legacy settings and exclude the machine being edited', t => {
  const store = fixture(t);
  const add = options => store.update({ action: 'add', options });
  assert.throws(() => add({ mode: 'local' }), /already/);
  fs.writeFileSync(path.join(store.root, 'connection.json'), JSON.stringify(ssh));
  assert.throws(() => add({ ...ssh, port: 2222, cwd: '/other' }), /already/);
  const [, second] = add({ mode: 'local' });
  assert.throws(() => store.assertUnique('primary', { mode: 'local' }), /already/);
  store.assertUnique(second.id, { mode: 'local' });
  assert.equal(add({ ...ssh, port: 22 }).length, 3);
});

test('invalid changes and failed writes leave the current list intact', t => {
  const store = fixture(t);
  const before = store.list();
  for (const change of [
    { action: 'remove', id: 'primary' }, { action: 'edit', id: '../' },
    { action: 'edit', id: 'primary', autoConnect: 'false' }, { action: 'edit', id: 'primary', name: 'x'.repeat(81) },
    { action: 'add', options: { mode: 'ssh' } }, { action: 'add', options: { ...ssh, host: '-flag' } }
  ]) assert.throws(() => store.update(change));
  fs.mkdirSync(path.join(store.root, 'machines.json.tmp'));
  assert.throws(() => store.update({ action: 'edit', id: 'primary', name: 'Office' }));
  assert.deepEqual(store.list(), before);
  assert.throws(() => store.directory('../'), /Invalid/);
});

test('an error after replacing the machine list cannot enable a failed addition on restart', t => {
  const store = fixture(t);
  const rename = fs.renameSync;
  let fail = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === store.file && fail) { fail = false; throw new Error('Directory flush failed'); }
  });
  for (const name of ['', 'Office']) {
    if (name) store.update({ action: 'edit', id: 'primary', name });
    const before = store.list();
    fail = true;
    assert.throws(() => store.update({ action: 'add', options: ssh }), /Directory flush failed/);
    assert.deepEqual(store.list(), before);
    assert.deepEqual(new MachineProfiles(store.root).list(), before);
    assert.deepEqual(fs.readdirSync(path.join(store.root, 'machines')), []);
  }
});

test('a failed re-add preserves the removed machine data', t => {
  const store = fixture(t);
  const [, second] = store.update({ action: 'add', options: ssh });
  store.update({ action: 'remove', id: second.id });
  const draft = path.join(store.directory(second.id), 'draft');
  fs.writeFileSync(draft, 'saved');
  const connection = path.join(store.directory(second.id), 'connection.json');
  const before = fs.readFileSync(connection, 'utf8');
  fs.mkdirSync(store.file + '.tmp');
  assert.throws(() => store.update({ action: 'add', options: { ...ssh, cwd: '/different' } }));
  assert.equal(fs.readFileSync(connection, 'utf8'), before);
  assert.equal(fs.readFileSync(draft, 'utf8'), 'saved');

  fs.rmdirSync(store.file + '.tmp');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === store.file) throw new Error('Directory flush failed');
  });
  assert.throws(() => store.update({ action: 'add', options: { ...ssh, cwd: '/different' } }), /flush failed/);
  assert.equal(fs.readFileSync(connection, 'utf8'), before);
  assert.deepEqual(new MachineProfiles(store.root).list(), store.list());
});

test('a broken storage index preserves the saved primary connection preference', t => {
  const store = fixture(t);
  store.update({ action: 'edit', id: 'primary', name: 'Studio', autoConnect: false });
  fs.writeFileSync(store.ownerFile, '{');
  const reopened = new MachineProfiles(store.root);
  assert.match(reopened.loadError, /machine-storage.json/);
  assert.deepEqual(reopened.list(), store.list());
});

test('an unreadable connection only affects that machine and does not prevent removal', t => {
  const store = fixture(t);
  const [, second] = store.update({ action: 'add', options: ssh });
  fs.writeFileSync(path.join(store.directory(second.id), 'connection.json'), '{');
  store.assertUnique('primary', { mode: 'local' });
  assert.equal(store.update({ action: 'remove', id: second.id }).length, 1);
});

test('a corrupt machine list preserves access to the original connection and cannot be overwritten', t => {
  const store = fixture(t);
  fs.writeFileSync(store.file, '{');
  const reopened = new MachineProfiles(store.root);
  assert.equal(reopened.list()[0].id, 'primary');
  assert.equal(reopened.list()[0].autoConnect, false);
  assert.throws(() => reopened.update({ action: 'add', options: ssh }), /machines.json/);
  assert.equal(fs.readFileSync(store.file, 'utf8'), '{');
});

test('legacy and persisted endpoint ownership survive restart and scans reuse validated draft identities', async t => {
  const { DraftStore } = require('../drafts.cjs');
  const store = fixture(t);
  const [, { id }] = store.update({ action: 'add', options: ssh });
  const directory = store.directory(id), key = 'access:user@studio:2222';
  const drafts = new DraftStore(path.join(directory, 'drafts'));
  const target = { machine: key, kind: 'composer', threadId: 'one', cwd: '/project' };
  drafts.save(target, { text: 'Saved' });
  const marker = path.join(directory, 'legacy-import.json');
  fs.writeFileSync(marker, JSON.stringify({ machine: key }));
  const legacy = new MachineProfiles(store.root);
  assert.equal((await legacy.transferFiles('primary', key)).owner, id);
  fs.writeFileSync(store.ownerFile, JSON.stringify({ [key]: id }));
  fs.unlinkSync(marker);
  const reopened = new MachineProfiles(store.root);
  const read = t.mock.method(fs.promises, 'readFile');
  for (let i = 0; i < 2; i++) {
    const transfer = await reopened.transferFiles('primary', key);
    assert.ok(transfer.files.includes(drafts.folder(target)));
  }
  assert.equal(read.mock.calls.filter(call => call.arguments[0].endsWith('draft.json')).length, 1);
});

async function returningServer(t) {
  const { DraftStore } = require('../drafts.cjs');
  const { ScheduleStore } = require('../scheduler.cjs');
  const { PreferencesStore } = require('../preferences.cjs');
  const store = fixture(t);
  const [, { id }] = store.update({ action: 'add', options: ssh });
  const key = store.key(id);
  const original = new DraftStore(path.join(store.root, 'drafts'));
  const remote = new DraftStore(path.join(store.directory(id), 'drafts'));
  const move = async dest => store.importEndpoint(dest, ssh,
    new PreferencesStore(path.join(store.directory(dest), 'preferences.json')),
    new ScheduleStore(), new Map(), await store.transferFiles(dest, key));
  const chat = { machine: key, kind: 'composer', threadId: 'chat', cwd: ssh.cwd };
  await move(id);
  store.update({ action: 'remove', id });
  return { original, remote, chat, moveBack: () => move('primary') };
}

test('a removed machine keeps its drafts until their pending uploads are captured', async t => {
  const { draftKey } = require('../drafts.cjs');
  const { original, remote, chat, moveBack } = await returningServer(t);
  remote.save(chat, { text: 'Local edit' });
  remote.prepareCapture(chat, remote.read(chat).revision, 'server');
  await assert.rejects(moveBack(), /Finish syncing drafts/);
  assert.equal(remote.read(chat).text, 'Local edit');
  assert.equal(original.read(chat), null);
  remote.finishCapture(draftKey(chat));
  const other = { ...chat, machine: 'access:local' };
  remote.save(other, { text: 'Unrelated' });
  remote.prepareCapture(other, remote.read(other).revision, 'server');
  await moveBack();
  assert.equal(original.read(chat).text, 'Local edit');
  assert.equal(remote.read(other).text, 'Unrelated');
});

test('conflicting queues prevent a transfer and keep both copies with their owners', async t => {
  const { QueueStore } = require('../queues.cjs');
  const { original, remote, chat, moveBack } = await returningServer(t);
  const queues = drafts => new QueueStore(path.join(drafts.directory, '..', 'queues'));
  const source = queues(remote), destination = queues(original);
  const machine = chat.machine, thread = { id: chat.threadId, cwd: chat.cwd };
  const queue = text => ({ machine, thread, key: machine + ':' + thread.id, messages: [
    { machine, thread, text, input: [], images: [], access: { sandbox: 'read-only', approvalPolicy: 'never' } }
  ] });
  source.save(queue('Latest'));
  destination.save(queue('Earlier'));
  await assert.rejects(moveBack(), /conflicting queue/i);
  assert.equal(source.list()[0].messages[0].text, 'Latest');
  assert.equal(destination.list()[0].messages[0].text, 'Earlier');
  destination.save({ ...queue('Earlier'), messages: [] });
  await moveBack();
  assert.equal(destination.list()[0].messages[0].text, 'Latest');
  assert.deepEqual(source.list(), []);
});

test('numbered prompts follow a transferred machine and roll back with its drafts', async t => {
  const { original, remote, chat, moveBack } = await returningServer(t);
  const base = { ...chat, threadId: null }, extra = { ...base, itemId: 'prompt-4' };
  remote.save(extra, { text: 'Additional prompt' });
  fs.rmSync(remote.promptDirectory(chat.machine), { recursive: true });
  const rollback = await moveBack();
  assert.equal(original.newChatDrafts(base).target.itemId, extra.itemId);
  assert.equal(remote.newChatDrafts(base).target.itemId, null);
  rollback();
  assert.equal(original.newChatDrafts(base).target.itemId, null);
  assert.equal(remote.newChatDrafts(base).target.itemId, extra.itemId);
});

test('returning drafts use empty folders but never overwrite another draft', async t => {
  const { original, remote, chat, moveBack } = await returningServer(t);
  fs.mkdirSync(original.folder(chat), { recursive: true });
  remote.save(chat, { text: 'Latest' });
  const rollback = await moveBack();
  assert.equal(original.read(chat).text, 'Latest');
  assert.equal(remote.read(chat), null);
  rollback();
  assert.deepEqual(fs.readdirSync(original.folder(chat)), []);
  original.save(chat, { text: 'Earlier' });
  await assert.rejects(moveBack(), /conflicting draft/i);
  assert.equal(original.read(chat).text, 'Earlier');
  assert.equal(remote.read(chat).text, 'Latest');
});

test('a damaged pending turn stays behind without hiding valid turns', async t => {
  const { original, remote, chat, moveBack } = await returningServer(t);
  chat.threadId = 'agent:zcode:thread:pending';
  for (const turn of ['one', 'two', 'three']) {
    remote.save(chat, { text: turn });
    remote.hold(chat, turn);
  }
  const folder = remote.pendingFolder(chat);
  const [first, second, last] = await fs.promises.readdir(folder);
  fs.writeFileSync(path.join(folder, first, 'draft.json'), '{');
  fs.writeFileSync(path.join(folder, second, 'turn.json'), '{');
  const expected = JSON.parse(fs.readFileSync(path.join(folder, last, 'turn.json'))).turnId;
  await moveBack();
  assert.deepEqual(original.pendingTurns(chat).map(turn => turn.text), [expected]);
  assert.deepEqual(fs.readdirSync(folder).sort(), [first, second].sort());
});

test('moving a server back merges pending turns and can roll the merge back', async t => {
  const { original, remote, chat, moveBack } = await returningServer(t);
  const empty = { ...chat, threadId: 'empty' };
  fs.mkdirSync(original.pendingFolder(empty), { recursive: true });
  original.save(chat, { text: 'Earlier' });
  original.hold(chat, 'earlier');
  for (const target of [chat, empty]) {
    remote.save(target, { text: 'Latest' });
    remote.hold(target, 'latest');
  }
  const turns = (drafts, target) => drafts.pendingTurns(target).map(turn => turn.turnId).sort();
  const rollback = await moveBack();
  assert.deepEqual(turns(original, chat), ['earlier', 'latest']);
  assert.deepEqual(turns(original, empty), ['latest']);
  assert.deepEqual(turns(remote, chat), []);
  rollback();
  assert.deepEqual(turns(original, chat), ['earlier']);
  assert.deepEqual(turns(original, empty), []);
  assert.deepEqual(turns(remote, chat), ['latest']);
  assert.deepEqual(turns(remote, empty), ['latest']);
  original.save(chat, { text: 'Conflicting' });
  original.hold(chat, 'latest');
  await assert.rejects(moveBack(), /same turn/);
  assert.equal(original.settle(chat, 'latest', 'queue').text, 'Conflicting');
  assert.equal(remote.settle(chat, 'latest', 'queue').text, 'Latest');
});

test('a failure before or after renaming source schedules leaves one copy on restart', async t => {
  const { ScheduleStore } = require('../scheduler.cjs');
  const { PreferencesStore } = require('../preferences.cjs');
  const store = fixture(t);
  const [, { id }] = store.update({ action: 'add', options: ssh });
  const key = store.key(id), directory = store.directory(id);
  const source = new ScheduleStore(path.join(store.root, 'schedules.json'));
  const destination = new ScheduleStore(path.join(directory, 'schedules.json'));
  const preferences = new PreferencesStore(path.join(directory, 'preferences.json'));
  const task = { id: 'one', threadId: 'chat', prompt: 'test', status: 'pending', machine: key, runAt: new Date().toISOString() };
  source.save([task]);
  const transfer = await store.transferFiles(id, key);
  const sessions = new Map([['primary', { schedules: source }]]);
  const move = () => store.importEndpoint(id, ssh, preferences, destination, sessions, transfer);
  fs.mkdirSync(source.file + '.tmp');
  assert.throws(move, /EISDIR|EPERM|EACCES/);
  assert.deepEqual(new ScheduleStore(source.file).tasks, [task]);
  assert.deepEqual(new ScheduleStore(destination.file).tasks, []);
  fs.rmdirSync(source.file + '.tmp');

  const rename = fs.renameSync, flush = fs.fsyncSync;
  let renamed = false, failed = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === source.file) renamed = true;
  });
  t.mock.method(fs, 'fsyncSync', fd => {
    if (renamed && !failed) { failed = true; throw new Error('Directory flush failed'); }
    flush(fd);
  });
  assert.throws(move, /Directory flush failed/);
  assert.deepEqual(new ScheduleStore(source.file).tasks, [task]);
  assert.deepEqual(new ScheduleStore(destination.file).tasks, []);
  assert.deepEqual(source.tasks, [task]);
  assert.deepEqual(destination.tasks, []);
});

test('moving a server back respects a cleared startup project and preserves other projects', async t => {
  const { ScheduleStore } = require('../scheduler.cjs');
  const { PreferencesStore } = require('../preferences.cjs');
  const store = fixture(t);
  const [, { id }] = store.update({ action: 'add', options: ssh });
  const key = store.key(id);
  const primary = new PreferencesStore(path.join(store.root, 'preferences.json'));
  const secondary = new PreferencesStore(path.join(store.directory(id), 'preferences.json'));
  primary.update({ startupProject: { machine: key, projectId: 'old' } });
  primary.update({ startupProject: { machine: 'access:local', projectId: 'local' } });
  store.importEndpoint(id, ssh, secondary, new ScheduleStore(), new Map(), await store.transferFiles(id, key));
  assert.equal(secondary.read().startupProjects[key], 'old');
  secondary.update({ startupProject: { machine: key, projectId: null } });
  store.importEndpoint('primary', ssh, primary, new ScheduleStore(), new Map(), await store.transferFiles('primary', key));
  assert.deepEqual(primary.read().startupProjects, { 'access:local': 'local' });
});
