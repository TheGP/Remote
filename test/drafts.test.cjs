const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DraftStore, draftKey } = require('../drafts.cjs');

const target = { machine: 'access:local', kind: 'composer', threadId: 'draft-chat', cwd: '/project', projectId: 'project-one' };
const image = { name: 'preview.png', url: 'data:image/png;base64,aGVsbG8=' };
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-codex-drafts-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return new DraftStore(path.join(directory, 'drafts'));
}

test('typed text, images and send choices survive fresh store instances without localStorage', t => {
  const store = fixture(t);
  store.save(target, { text: '  Unsent\nmessage\n', images: [image], hours: 168, model: 'gpt-6.1-sol', effort: 'high', mode: 'plan', access: 'read-only' });
  const restarted = new DraftStore(store.directory);
  const draft = restarted.read(target);
  assert.equal(draft.text, '  Unsent\nmessage\n'); assert.equal(draft.hours, 168); assert.equal(draft.mode, 'plan');
  assert.equal(draft.images[0].url, image.url); assert.equal(draft.images[0].name, image.name);
  assert.deepEqual(restarted.last(target.machine).draft, draft);
  assert.equal(fs.statSync(path.join(store.folder(target), 'draft.json')).mode & 0o777, 0o600);
  const asset = path.join(store.folder(target), store.metadata(target).images[0].file);
  fs.utimesSync(asset, 1, 1);
  store.save(target, { text: 'Only the text changed' });
  assert.equal(fs.statSync(asset).mtimeMs, 1000, 'Typing rewrote image data');
  assert.equal(store.read(target).images[0].url, image.url);
});

test('draft markers read metadata without loading images and stay separate by chat and machine', async t => {
  const store = fixture(t);
  const ids = [target.threadId, 'other-chat'];
  assert.deepEqual(await store.indicators(target.machine, ids), []);
  store.save(target, { text: ' \n ' }); assert.deepEqual(await store.indicators(target.machine, ids), []);
  store.save(target, { text: 'Unsent prompt' });
  assert.deepEqual(await new DraftStore(store.directory).indicators(target.machine, ids), [target.threadId]);
  assert.deepEqual(await store.indicators('access:other-machine', ids), []);
  store.save(target, { text: '', images: [image] });
  fs.unlinkSync(path.join(store.folder(target), store.metadata(target).images[0].file));
  assert.deepEqual(await store.indicators(target.machine, ids), [target.threadId]);
  assert.throws(() => store.read(target), /ENOENT/);
  store.clear(target); assert.deepEqual(await store.indicators(target.machine, ids), []);
});

test('drafts stay separate across chats, machines, projects, folders and editor types', t => {
  const store = fixture(t);
  const targets = [target, { ...target, threadId: 'other-chat' }, { ...target, machine: 'access:user@server:22' }, { ...target, threadId: null }, { ...target, threadId: null, projectId: 'project-two' }, { ...target, threadId: null, cwd: '/other-folder' }, { ...target, kind: 'edit-message', itemId: 'turn-one' }, { ...target, kind: 'edit-queue', itemId: 'queued-one' }, { ...target, kind: 'edit-schedule', itemId: 'scheduled-one' }];
  for (const [index, value] of targets.entries()) store.save(value, { text: 'Draft ' + index });
  for (const [index, value] of targets.entries()) assert.equal(new DraftStore(store.directory).read(value).text, 'Draft ' + index);
  assert.equal(draftKey(target), draftKey({ ...target, cwd: '/moved', projectId: 'moved-project' }));
  const emptyEditor = targets[6]; store.save(emptyEditor, { text: '' });
  assert.equal(store.read(emptyEditor).text, '', 'An intentionally empty edit reverted to the original message');
  const scheduled = targets.at(-1);
  store.save(scheduled, { text: 'Unfinished scheduled edit', runAt: '2026-12-01T12:30', repeatHours: 168 });
  const restored = new DraftStore(store.directory).last(target.machine);
  assert.equal(restored.target.kind, 'edit-schedule'); assert.equal(restored.draft.runAt, '2026-12-01T12:30'); assert.equal(restored.draft.repeatHours, 168);
  assert.throws(() => store.save(scheduled, { runAt: 'not a date' }));
});

test('new chat lookup finds numbered drafts across gaps and isolates projects without reloading unrelated drafts', t => {
  const store = fixture(t), base = { ...target, threadId: null };
  const first = { ...base, itemId: 'prompt-1' }, latest = { ...base, itemId: 'prompt-10' };
  store.save(base, { text: 'Original' });
  store.save(first, { text: 'First' });
  store.save(latest, { text: 'Latest' });
  store.save({ ...base, projectId: 'another', itemId: 'prompt-12' }, { text: 'Other' });
  store.clear(first);
  store.save(target, { text: 'Unrelated chat' });
  const reopened = new DraftStore(store.directory);
  const coldReads = t.mock.method(fs, 'readFileSync');
  const lookup = () => reopened.newChatDrafts(base);
  assert.deepEqual(lookup().target, latest);
  assert.equal(lookup().nextTarget.itemId, 'prompt-11');
  assert.deepEqual(coldReads.mock.calls.map(call => call.arguments[0]), [store.promptFile(base.machine)]);
  coldReads.mock.resetCalls();
  assert.equal(lookup().target.itemId, 'prompt-10');
  assert.equal(coldReads.mock.calls.length, 0);
  reopened.clear(latest);
  assert.equal(lookup().target.itemId, null);
  reopened.save(first, { text: 'Restored' });
  assert.deepEqual(lookup().target, first);
});

test('existing numbered drafts are indexed once, even with a missing earlier slot', async t => {
  const store = fixture(t), base = { ...target, threadId: null };
  const legacy = { ...base, itemId: 'prompt-3' };
  store.save(legacy, { text: 'Before upgrade' });
  fs.unlinkSync(store.promptFile(base.machine));
  await store.migratePrompts();
  const reopened = new DraftStore(store.directory);
  const reads = t.mock.method(fs.promises, 'readFile');
  await reopened.migratePrompts();
  assert.equal(reads.mock.calls.length, 0);
  assert.deepEqual(reopened.newChatDrafts(base).target, legacy);
});

test('missing or damaged prompt indexes rebuild from intact drafts after migration', async t => {
  const store = fixture(t), base = { ...target, threadId: null };
  const latest = { ...base, itemId: 'prompt-3' };
  store.save(latest, { text: 'Still here', images: [image] });
  await store.migratePrompts();
  const file = store.promptFile(base.machine);
  for (const damage of [null, '{', '{}', '{"bad":"value"}']) {
    if (damage === null) fs.unlinkSync(file);
    else fs.writeFileSync(file, damage);
    const reopened = new DraftStore(store.directory);
    await reopened.migratePrompts();
    assert.equal(reopened.newChatDrafts({ ...base, projectId: 'other' }).target.itemId, null);
    assert.deepEqual(reopened.newChatDrafts(base).target, latest);
    assert.equal(reopened.read(latest).images[0].url, image.url);
    assert.deepEqual(Object.values(JSON.parse(fs.readFileSync(file, 'utf8'))), [[3]]);
  }
});

test('migration writes one sorted prompt index per machine regardless of draft count', async t => {
  const store = fixture(t), base = { ...target, threadId: null };
  const machines = [base.machine, 'access:second'];
  for (const machine of machines) {
    for (let i = 1; i <= 50; i++) {
      const legacy = { ...base, machine, itemId: 'prompt-' + i };
      store.write(path.join(store.folder(legacy), 'draft.json'), { version: 1, target: legacy, text: 'Legacy', images: [] });
    }
  }
  const writes = t.mock.method(store, 'write');
  await store.migratePrompts();
  assert.equal(writes.mock.calls.length, machines.length + 1);
  for (const machine of machines) {
    assert.equal(writes.mock.calls.filter(call => call.arguments[0] === store.promptFile(machine)).length, 1);
    assert.equal(store.newChatDrafts({ ...base, machine }).target.itemId, 'prompt-50');
  }
});

test('the first edit after declining a draft preserves a prompt that synced meanwhile', t => {
  const { EventEmitter } = require('node:events');
  const { registerDraftIpc } = require('../drafts.cjs');
  const store = fixture(t), ipc = new EventEmitter(), base = { ...target, threadId: null }, changed = [];
  ipc.handle = ipc.on;
  registerDraftIpc(ipc, store, () => {}, () => {}, value => changed.push(value));
  store.save(base, { text: 'Original' });
  const first = store.newChatDrafts(base).nextTarget;
  new DraftStore(store.directory).save(first, { text: 'Synced', images: [image] });
  const event = {};
  ipc.emit('save-new-prompt', event, base, { text: 'Edited', images: [image] });
  const created = event.returnValue.value;
  assert.equal(created.target.itemId, 'prompt-2');
  assert.deepEqual(changed, [created.target]);
  assert.equal(store.read(created.target).revision, created.revision);
  assert.equal(store.read(created.target).text, 'Edited');
  assert.equal(store.read(first).text, 'Synced');
  assert.equal(store.read(first).images[0].url, image.url);
  assert.equal(store.read(base).text, 'Original');
});

test('failed sync capture retries the saved prompt once without allocating another slot or reviving deleted text', t => {
  const { EventEmitter } = require('node:events');
  const { registerDraftIpc } = require('../drafts.cjs');
  const store = fixture(t), ipc = new EventEmitter(), base = { ...target, threadId: null };
  ipc.handle = ipc.on;
  const captured = [], errors = [];
  let offline = true, namespace = 'original';
  const retry = registerDraftIpc(ipc, store, () => {}, error => errors.push(error), value => {
    if (offline) throw new Error('Outbox unavailable');
    captured.push(value);
  }, () => namespace);
  const save = text => {
    const event = {};
    ipc.emit('save-new-prompt', event, base, { text });
    const created = event.returnValue.value;
    assert.equal(store.read(created.target).revision, created.revision);
    return created.target;
  };
  const saved = save('Edited'), removed = save('Temporary');
  assert.equal(errors.length, 2);
  store.clear(removed);
  offline = false;
  namespace = 'other'; retry();
  assert.deepEqual(captured, []);
  namespace = 'original'; retry(); retry();
  assert.deepEqual(captured, [saved]);
  assert.deepEqual(store.list().map(value => value.text), ['Edited']);
});

test('draft retries survive restart with the latest edit and its stale baseline', t => {
  const { EventEmitter } = require('node:events');
  const { registerDraftIpc } = require('../drafts.cjs');
  const store = fixture(t), ipc = new EventEmitter(), event = {};
  ipc.handle = ipc.on;
  registerDraftIpc(ipc, store, () => {}, () => {}, () => { throw new Error('Outbox unavailable'); });
  ipc.emit('save-new-prompt', event, { ...target, threadId: null }, { text: 'First' });
  const saved = event.returnValue.value.target;
  ipc.emit('save-draft', event, saved, { text: 'Second' }, { text: 'Older' });
  assert.equal(event.returnValue.value, true);
  ipc.emit('save-draft', event, saved, { text: 'Latest' }, { text: 'Second' });
  assert.equal(event.returnValue.value, true);
  const captured = [];
  const retryAfterRestart = () => {
    const fresh = new DraftStore(store.directory), next = new EventEmitter();
    next.handle = next.on;
    const retry = registerDraftIpc(next, fresh, () => {}, () => {}, (value, stale) => captured.push([fresh.read(value).text, stale]));
    retry();
  };
  retryAfterRestart(); retryAfterRestart();
  assert.deepEqual(captured, [['Latest', true]]);
});

test('an interrupted replacement preserves a pending draft from the previous app version', t => {
  const { EventEmitter } = require('node:events');
  const { registerDraftIpc } = require('../drafts.cjs');
  const original = fixture(t), ipc = new EventEmitter(), event = {};
  ipc.handle = ipc.on;
  original.save(target, { text: 'Still pending' });
  const { revision } = original.read(target);
  original.write(path.join(original.directory, 'pending-captures.json'), [{ target, revision, namespace: null, stale: true }]);
  const store = new DraftStore(original.directory);
  registerDraftIpc(ipc, store, () => {});
  fs.mkdirSync(path.join(store.folder(target), 'draft.json.tmp'));
  ipc.emit('save-draft', event, target, { text: 'Failed replacement' });
  assert.ok(event.returnValue.error);
  const fresh = new DraftStore(store.directory), captured = [];
  ipc.removeAllListeners();
  const retry = registerDraftIpc(ipc, fresh, () => {}, assert.fail,
    (value, stale) => captured.push([fresh.read(value).text, stale]));
  retry(); retry();
  assert.deepEqual(captured, [['Still pending', true]]);
  assert.equal(new DraftStore(store.directory).pendingCaptures.size, 0);
});

test('a failed last-draft marker still returns the committed prompt slot', t => {
  const { EventEmitter } = require('node:events');
  const { registerDraftIpc } = require('../drafts.cjs');
  const store = fixture(t), ipc = new EventEmitter(), event = {}, captured = [];
  ipc.handle = ipc.on;
  registerDraftIpc(ipc, store, () => {}, () => {}, value => captured.push(value));
  const marker = store.lastFile(target.machine) + '.tmp';
  fs.mkdirSync(marker, { recursive: true });
  const log = t.mock.method(console, 'error', () => {});
  ipc.emit('save-new-prompt', event, { ...target, threadId: null }, { text: 'First' });
  assert.ifError(event.returnValue.error);
  const saved = event.returnValue.value.target;
  assert.equal(saved.itemId, 'prompt-1');
  assert.deepEqual(captured, [saved]);
  assert.equal(log.mock.calls.length, 1);
  fs.rmdirSync(marker);
  ipc.emit('save-draft', event, saved, { text: 'Edited' });
  assert.equal(store.last(target.machine).draft.text, 'Edited');
  assert.equal(store.list().length, 1);
});

test('new chat previews find the latest slot without changing the last active conversation', t => {
  const { EventEmitter } = require('node:events');
  const { registerDraftIpc } = require('../drafts.cjs');
  const store = fixture(t), ipc = new EventEmitter(), base = { ...target, threadId: null };
  ipc.handle = ipc.on;
  registerDraftIpc(ipc, store, () => {});
  store.save({ ...base, itemId: 'prompt-2' }, { text: 'Latest', images: [image] });
  store.save(target, { text: 'Active conversation' });
  const read = mode => {
    const event = {};
    ipc.emit('read-draft', event, base, mode);
    return event.returnValue.value;
  };
  const images = t.mock.method(store, 'readImages');
  assert.equal(read('choose-provider').draft.text, 'Latest');
  assert.equal(images.mock.calls.length, 0);
  assert.equal(read('new-chat-preview').draft.images[0].url, image.url);
  assert.equal(store.last(target.machine).target.threadId, target.threadId);
  assert.equal(read('new-chat').draft.text, 'Latest');
  assert.equal(store.last(target.machine).target.itemId, 'prompt-2');
});

test('moving a new-chat draft preserves its contents and images before removing its old copy', t => {
  const store = fixture(t); const fresh = { ...target, threadId: null };
  store.save(fresh, { text: 'Not accepted yet', images: [image], hours: 24, repeatHours: 6, model: '', effort: '', explicitDefault: true, mode: 'default', access: 'workspace-write' });
  assert.equal(new DraftStore(store.directory).read(fresh).explicitDefault, true);
  store.move(fresh, target);
  assert.equal(store.read(fresh), null); assert.equal(store.read(target).text, 'Not accepted yet');
  assert.equal(new DraftStore(store.directory).last(target.machine).target.threadId, target.threadId);
  assert.equal(store.read(target).images[0].url, image.url);
  assert.equal(store.read(target).explicitDefault, true);
  assert.equal(store.read(target).repeatHours, 6);
  store.save(target, { text: '', images: [] });
  assert.equal(store.read(target), null); assert.equal(fs.existsSync(store.folder(target)), false);
  assert.equal(store.last(target.machine), null);
});

test('image replacements clean old assets and invalid images cannot replace a saved draft', t => {
  const store = fixture(t); store.save(target, { text: 'Keep me', images: [image] });
  for (const url of ['https://example.com/image.png', 'file:///private/file', 'data:image/svg+xml;base64,PHN2Zy8+', 'data:text/html;base64,aGVsbG8=']) assert.throws(() => store.save(target, { images: [{ name: 'unsafe', url }] }));
  assert.equal(store.read(target).text, 'Keep me'); assert.equal(store.read(target).images[0].url, image.url);
  store.save(target, { images: [{ ...image, url: 'data:image/png;base64,bmV3' }] });
  assert.equal(fs.readdirSync(store.folder(target)).filter(file => file.startsWith('image-')).length, 1);
  assert.throws(() => store.save(target, { hours: 25 }));
  for (const repeatHours of [-1, 1.5, 25, 192, '24']) assert.throws(() => store.save(target, { repeatHours }));
  assert.throws(() => store.save({ ...target, kind: 'other' }, { text: 'x' }));
  assert.throws(() => store.save(target, { unexpected: 'x' }));
});

test('failed writes and failed moves retain the last successfully saved prompt', t => {
  const store = fixture(t); store.save(target, { text: 'Saved prompt' });
  fs.mkdirSync(path.join(store.folder(target), 'draft.json.tmp'));
  assert.throws(() => store.save(target, { text: 'Not saved' }));
  assert.equal(new DraftStore(store.directory).read(target).text, 'Saved prompt');
  const destination = { ...target, threadId: 'cannot-move' }; fs.mkdirSync(store.folder(destination), { recursive: true });
  fs.mkdirSync(path.join(store.folder(destination), 'draft.json.tmp'));
  assert.throws(() => store.move(target, destination));
  assert.equal(store.read(target).text, 'Saved prompt');
});

test('corrupt metadata and unsafe asset paths fail without reading outside draft storage', t => {
  const store = fixture(t); store.save(target, { text: 'Safe', images: [image] });
  const file = path.join(store.folder(target), 'draft.json'); const data = JSON.parse(fs.readFileSync(file));
  data.images[0].file = '../../outside.png'; fs.writeFileSync(file, JSON.stringify(data));
  assert.throws(() => store.read(target), /Invalid saved draft image/);
  data.version = 2; fs.writeFileSync(file, JSON.stringify(data));
  assert.throws(() => store.read(target), /Invalid saved draft/);
});

test('editor IPC keeps stale typed text locally and flags conflicting text or schedule baselines before mutation', t => {
  const { EventEmitter } = require('node:events');
  const { registerDraftIpc } = require('../drafts.cjs');
  const store = fixture(t), ipc = new EventEmitter(), captures = [];
  ipc.handle = ipc.on;
  registerDraftIpc(ipc, store, () => {}, () => {}, (target, stale) => captures.push({ target, stale }));
  const editor = { ...target, kind: 'edit-message', itemId: 'turn' };
  store.save(editor, { text: 'Peer edited this' });
  const event = {}; ipc.emit('save-draft', event, editor, { text: 'Original plus local typing' }, { text: 'Original' });
  assert.equal(event.returnValue.error, undefined);
  assert.equal(store.read(editor).text, 'Original plus local typing'); assert.equal(captures.at(-1).stale, true);
  ipc.emit('save-draft', {}, editor, { text: 'More typing' }, { text: 'Original plus local typing' });
  assert.equal(captures.at(-1).stale, false);
  const scheduled = { ...editor, kind: 'edit-schedule' };
  store.save(scheduled, { text: 'Same text', runAt: '2026-12-01T15:00' });
  ipc.emit('save-draft', {}, scheduled, { text: 'Same text', runAt: '2026-12-02T15:00' }, { text: 'Same text', runAt: '2026-12-01T14:00' });
  assert.equal(captures.at(-1).stale, true);
  ipc.emit('save-draft', {}, scheduled, { text: 'Same text', repeatHours: 24 }, { text: 'Same text', repeatHours: null });
  assert.equal(captures.at(-1).stale, false);
  ipc.emit('save-draft', {}, scheduled, { text: 'Same text', repeatHours: 0 }, { text: 'Same text', repeatHours: 6 });
  assert.equal(captures.at(-1).stale, true);
  const invalid = {}; ipc.emit('save-draft', invalid, editor, { text: 'Must not save' }, { unknown: 'bad baseline' });
  assert.match(invalid.returnValue.error, /baseline/); assert.equal(store.read(editor).text, 'More typing');
});


test('editor Cancel uses the same stale baseline check before clearing a newer shared draft', t => {
  const { EventEmitter } = require('node:events');
  const { registerDraftIpc } = require('../drafts.cjs');
  const store = fixture(t), ipc = new EventEmitter(), captured = [];
  ipc.handle = ipc.on;
  registerDraftIpc(ipc, store, () => {}, () => {}, (target, stale) => captured.push(stale));
  const editor = { ...target, kind: 'edit-message', itemId: 'cancel-turn' };
  store.save(editor, { text: 'New peer draft' });
  const event = {}; ipc.emit('clear-draft', event, editor, undefined, { text: 'Old visible draft' });
  assert.equal(event.returnValue.error, undefined); assert.equal(store.read(editor), null); assert.equal(captured.at(-1), true);
});

test('draft baselines treat absent reasoning flags like false and catch changes', t => {
  const { EventEmitter } = require('node:events');
  const { registerDraftIpc } = require('../drafts.cjs');
  const store = fixture(t), ipc = new EventEmitter(), captures = [];
  ipc.handle = ipc.on;
  registerDraftIpc(ipc, store, () => {}, () => {}, (_target, stale) => captures.push(stale));
  for (const field of ['explicitDefault', 'inheritEffort']) {
    for (const [visible, synced, stale] of [[null, false, false], [false, null, false], [null, true, true], [true, false, true]]) {
      store.clear(target);
      store.save(target, { text: 'Same synced draft', ...(synced === null ? {} : { [field]: synced }) });
      const event = {};
      ipc.emit('save-draft', event, target, { text: 'Local typing' }, { text: 'Same synced draft', [field]: visible });
      assert.equal(event.returnValue.value, true);
      assert.equal(captures.at(-1), stale, `Visible ${field} ${visible}, synced ${synced}`);
    }
  }
});


test('consuming a sent draft is conditional on its text, settings and attachments', t => {
  const { EventEmitter } = require('node:events');
  const { registerDraftIpc } = require('../drafts.cjs');
  const store = fixture(t), ipc = new EventEmitter(), changed = [];
  ipc.handle = ipc.on;
  registerDraftIpc(ipc, store, () => {}, () => {}, (...args) => changed.push(args));
  const save = {};
  ipc.emit('save-draft', save, target, { text: 'Sent text', images: [image], effort: 'high', inheritEffort: true });
  const sent = save.returnValue.revision;
  assert.match(sent, /^[a-f0-9]{64}$/);
  assert.equal(store.read(target).revision, sent);

  store.save(target, { effort: 'low' });
  assert.equal(store.read(target).revision, sent);
  const replacement = { ...image, url: 'data:image/png;base64,bmV3' };
  store.save(target, { images: [replacement] });
  const rejected = {};
  ipc.emit('consume-draft', rejected, target, sent);
  assert.equal(rejected.returnValue.value, false);
  assert.equal(store.read(target).images[0].url, replacement.url);
  assert.equal(changed.length, 1);

  const consumed = {};
  ipc.emit('consume-draft', consumed, target, store.read(target).revision);
  assert.equal(consumed.returnValue.value, true);
  assert.equal(store.read(target), null);
  assert.equal(changed.length, 2);
});

test('pending sends keep their own images and survive newer drafts, restarts and rejected confirmations', t => {
  const { EventEmitter } = require('node:events');
  const { registerDraftIpc } = require('../drafts.cjs');
  const store = fixture(t), ipc = new EventEmitter();
  ipc.handle = ipc.on;
  registerDraftIpc(ipc, store, () => {});
  const request = (method, ...args) => {
    const event = {};
    ipc.emit(method, event, target, ...args);
    assert.ifError(event.returnValue.error);
    return event.returnValue.value;
  };
  store.save(target, { text: 'Original', images: [image] });
  const revision = store.read(target).revision;
  assert.equal(request('consume-draft', '0'.repeat(64), 'wrong'), false);
  const recovery = { previousTurnId: 'prior', speed: 'priority', skills: [{ type: 'skill', name: 'cr', path: '/skills/cr/SKILL.md' }] };
  assert.equal(request('consume-draft', revision, 'first', recovery), true);
  assert.deepEqual(store.list(), []);
  const restarted = new DraftStore(store.directory);
  assert.deepEqual(restarted.pendingTurns(target), [{ turnId: 'first', previousTurnId: 'prior' }]);
  assert.deepEqual(restarted.pendingTurns({ ...target, machine: 'access:other' }), []);
  restarted.save(target, { text: 'Follow-up' });
  assert.deepEqual(restarted.read(target).images, []);
  const original = request('settle-draft', 'first', 'restore');
  assert.equal(original.text, 'Original');
  assert.deepEqual(original.recovery, recovery);
  assert.equal(original.images[0].url, image.url);
  assert.equal(restarted.read(target).text, 'Follow-up');
  assert.equal(request('consume-draft', restarted.read(target).revision, 'second'), true);
  request('settle-draft', 'second', 'confirm');
  assert.deepEqual(restarted.pendingTurns(target), [{ turnId: 'first', previousTurnId: 'prior' }]);
  request('settle-draft', 'first', 'restore');
  assert.equal(restarted.read(target).revision, revision);
  assert.deepEqual(restarted.read(target).recovery, recovery);
  assert.equal(restarted.read(target).recoveredTurnId, 'first');
  restarted.save(target, { text: 'Changed' });
  assert.equal(restarted.read(target).recovery, undefined);
  assert.equal(restarted.read(target).recoveredTurnId, undefined);
  assert.deepEqual(restarted.pendingTurns(target), []);
  assert.equal(fs.existsSync(store.pendingFolder(target)), false);
  store.hold(target, 'third');
  store.settle(target, 'third', 'confirm');
  assert.equal(fs.existsSync(store.pendingFolder(target)), false);
});

test('reopened ZCode sends retain their prompt and log version without reading attachments', t => {
  const store = fixture(t), chat = { ...target, threadId: 'agent:zcode:thread:held' };
  store.save(chat, { text: '  Original question\n', images: [image] });
  store.hold(chat, 'first', store.read(chat).revision, { historyEpoch: 'old', sourceCommandId: 'original' });
  const restarted = new DraftStore(store.directory);
  restarted.readImages = () => assert.fail('Listing held drafts loaded an attachment');
  const [held] = restarted.pendingTurns(chat);
  assert.equal(held.text, 'Original question');
  assert.equal(held.historyEpoch, 'old');
  assert.equal(held.sourceCommandId, 'original');
  assert.equal(held.attachmentCount, 1);
});

test('a failed source recovery check leaves no duplicate draft to upload after a move', t => {
  const { EventEmitter } = require('node:events');
  const { registerDraftIpc } = require('../drafts.cjs');
  const store = fixture(t), source = { ...target, threadId: null, itemId: 'prompt-1' };
  store.save(source, { text: 'Original' });
  const revision = store.read(source).revision;
  store.prepareCapture(source, revision, null);
  const file = store.capturePath(draftKey(source)), read = fs.readFileSync;
  const failure = t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (path === file) throw new Error('Temporary read failure');
    return read(path, ...args);
  });
  t.mock.method(console, 'error', () => {});
  const fresh = new DraftStore(store.directory);
  failure.mock.restore();
  const ipc = new EventEmitter(), event = {}, uploaded = [];
  ipc.handle = ipc.on;
  const retry = registerDraftIpc(ipc, fresh, () => {}, () => {}, value => uploaded.push(draftKey(value)));
  ipc.emit('move-draft', event, source, target, revision);
  assert.match(event.returnValue.error, /recover this pending draft/);
  assert.equal(fresh.read(source).text, 'Original');
  assert.equal(fresh.read(target), null);
  retry();
  assert.deepEqual(uploaded, [draftKey(source)]);
});

for (const stage of ['source removal', 'destination cleanup']) test(`a failed ${stage} rolls back the destination before draft retries`, t => {
  const { EventEmitter } = require('node:events');
  const { registerDraftIpc } = require('../drafts.cjs');
  const store = fixture(t), source = { ...target, threadId: null, itemId: 'prompt-1' };
  store.save(source, { text: 'Original', images: [image] });
  const revision = store.read(source).revision;
  store.prepareCapture(source, revision, null);
  const ipc = new EventEmitter(), event = {}, uploaded = [];
  ipc.handle = ipc.on;
  const retry = registerDraftIpc(ipc, store, () => {}, () => {}, value => uploaded.push(draftKey(value)));
  const cleanup = stage === 'destination cleanup';
  const method = cleanup ? 'readdirSync' : 'rmSync', original = fs[method];
  const failure = t.mock.method(fs, method, (folder, ...args) => {
    if (folder === store.folder(cleanup ? target : source)) {
      if (!cleanup) fs.unlinkSync(path.join(folder, store.metadata(source).images[0].file));
      throw new Error(stage);
    }
    return original(folder, ...args);
  });
  ipc.emit('move-draft', event, source, target, revision);
  failure.mock.restore();
  assert.equal(event.returnValue.error, stage);
  assert.equal(store.pendingCaptures.has(draftKey(target)), false);
  assert.equal(store.read(target), null);
  assert.equal(store.last(source.machine).draft.images[0].url, image.url);
  retry();
  assert.deepEqual(uploaded, [draftKey(source)]);
});

test('moving a composer draft checks its revision and preserves existing destination drafts', t => {
  const { EventEmitter } = require('node:events');
  const { registerDraftIpc } = require('../drafts.cjs');
  const store = fixture(t), ipc = new EventEmitter(), changed = [];
  ipc.handle = ipc.on;
  registerDraftIpc(ipc, store, () => {}, () => {}, target => changed.push(target));
  const source = { ...target, threadId: null };
  const move = revision => {
    const event = {};
    ipc.emit('move-draft', event, source, target, revision);
    return event.returnValue.value;
  };
  store.save(source, { text: 'Original draft', images: [image] });
  const sentRevision = store.read(source).revision;
  store.save(source, { text: 'Newer synced draft' });
  const asset = path.join(store.folder(source), store.metadata(source).images[0].file);
  const bytes = fs.readFileSync(asset);
  fs.unlinkSync(asset);
  const revision = {};
  ipc.emit('draft-revision', revision, source);
  assert.match(revision.returnValue.value, /^[a-f0-9]{64}$/);
  assert.notEqual(revision.returnValue.value, sentRevision);
  assert.equal(move(sentRevision), null);
  fs.writeFileSync(asset, bytes);
  assert.equal(store.read(source).text, 'Newer synced draft');
  assert.equal(store.read(target), null);

  const newerRevision = store.read(source).revision;
  store.save(target, { text: 'Destination draft' });
  assert.equal(move(newerRevision), null);
  assert.equal(store.read(source).text, 'Newer synced draft');
  assert.equal(store.read(target).text, 'Destination draft');
  assert.deepEqual(changed, []);

  store.clear(target);
  assert.equal(move(newerRevision), store.read(target).revision);
  assert.equal(store.read(target).images[0].url, image.url);
  assert.equal(store.read(source), null);
  assert.deepEqual(changed, [target, source]);
});

test('a first-send recovery draft can only be saved into an empty composer', t => {
  const { EventEmitter } = require('node:events');
  const { registerDraftIpc } = require('../drafts.cjs');
  const store = fixture(t), ipc = new EventEmitter(), changed = [];
  ipc.handle = ipc.on;
  registerDraftIpc(ipc, store, () => {}, () => {}, target => changed.push(target));
  const recover = {};
  ipc.emit('save-draft-if-empty', recover, target, { text: '  First send\n', images: [image], hours: 6 });
  assert.equal(recover.returnValue.value, store.read(target).revision);
  assert.equal(store.read(target).images[0].url, image.url);
  assert.equal(store.read(target).hours, 6);
  const skipped = {};
  ipc.emit('save-draft-if-empty', skipped, target, { text: 'Another prompt' });
  assert.equal(skipped.returnValue.value, null);
  assert.equal(store.read(target).text, '  First send\n');
  assert.deepEqual(changed, [target]);
});

test('a forced save supersedes an in-flight autosave in either IPC delivery order', t => {
  const { EventEmitter } = require('node:events');
  const { randomUUID } = require('node:crypto');
  const { registerDraftIpc } = require('../drafts.cjs');
  const store = fixture(t), ipc = new EventEmitter(), sender = {}, captures = [];
  ipc.handle = ipc.on;
  registerDraftIpc(ipc, store, () => {}, () => {}, (_target, stale) => captures.push(stale));

  for (const autosaveFirst of [true, false]) {
    const writeId = randomUUID(), expected = { text: 'Existing draft' };
    const editor = { ...target, kind: 'edit-message', itemId: 'edited-turn' };
    const editorWrite = randomUUID();
    store.save(target, expected);
    store.save(editor, expected);
    const autosave = () => ipc.emit('autosave-draft', { sender }, target, { text: 'Earlier typing' }, expected, writeId);
    const autosaveEditor = () => ipc.emit('autosave-draft', { sender }, editor, { text: 'Earlier edit' }, expected, editorWrite);
    if (autosaveFirst) { autosave(); autosaveEditor(); }
    const event = { sender };
    ipc.emit('save-draft', event, target, { text: 'Latest text on close' }, expected, writeId);
    assert.equal(event.returnValue.error, undefined);
    ipc.emit('save-draft', event, editor, { text: 'Latest edit on close' }, expected, editorWrite);
    assert.equal(event.returnValue.error, undefined);
    if (!autosaveFirst) { autosave(); autosaveEditor(); }
    assert.equal(store.read(target).text, 'Latest text on close');
    assert.equal(store.read(editor).text, 'Latest edit on close');
    assert.equal(captures.some(Boolean), false, 'The pending autosave looked like a remote draft edit');

    const discardId = randomUUID(), editBaseline = { text: 'Latest edit on close' };
    const pendingEdit = () => ipc.emit('autosave-draft', { sender }, editor, { text: 'Cancelled edit' }, editBaseline, discardId);
    if (autosaveFirst) pendingEdit();
    ipc.emit('clear-draft', event, editor, undefined, editBaseline, discardId);
    assert.equal(event.returnValue.error, undefined);
    if (!autosaveFirst) pendingEdit();
    assert.equal(store.read(editor), null, 'The pending autosave restored a cancelled edit');
    assert.equal(captures.some(Boolean), false);
  }
});
