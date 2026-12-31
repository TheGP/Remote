const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SharedScheduleDatabase } = require('../shared-schedules-host.cjs');
const { ConversationSync } = require('../conversation-sync.cjs');
const { StateDatabase, stateKey, hash, blobGraceMs, storedShortcut } = require('../sync-state.cjs');

const machine = 'access:conversation-host:22';
const draft = text => ({ text, images: [], model: 'saved-model', effort: 'high', mode: 'default', access: 'read-only' });
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-codex-conversation-sync-'));
  const file = path.join(directory, 'shared.sqlite');
  const databases = [new SharedScheduleDatabase(file), new SharedScheduleDatabase(file)];
  const clients = databases.map((database, index) => {
    const local = new Map(), applied = [], calls = [], errors = [];
    const shared = { enabled: true, key: 'fixture-server:/shared', online: async () => {}, failed: error => errors.push(error), bridge: { call: async (method, args) => {
      const copy = structuredClone(args); calls.push({ method, args: copy });
      return database.request(method, copy, 'computer-' + index).result;
    } } };
    const client = { local, applied, calls, errors, shared, database };
    const make = () => {
      const sync = new ConversationSync({ directory: path.join(directory, 'computer-' + index), shared, apply: async (entry, sync) => {
        if (entry.value?.images?.length) await sync.images(entry.value, true);
        local.set(entry.key, structuredClone(entry.value)); applied.push(structuredClone(entry)); return true;
      } });
      sync.soon = () => {};
      return sync;
    };
    client.sync = make();
    client.edit = (kind, id, value, seed = false, selectedMachine = machine) => {
      local.set(stateKey(kind, selectedMachine, id), structuredClone(value));
      client.sync.capture(kind, selectedMachine, id, value, seed);
    };
    client.restart = () => { client.sync.close(); client.sync = make(); };
    return client;
  });
  t.after(() => { clients.forEach(client => client.sync.close()); databases.forEach(database => database.close()); fs.rmSync(directory, { recursive: true, force: true }); });
  return { directory, a: clients[0], b: clients[1] };
}
function operation(kind, id, value, opId = kind + '-' + id, base = 0) { return { kind, machine, id, value, opId, base }; }

test('legacy shortcut writes preserve workflows and current editors can convert them explicitly', async t => {
  const { a, b } = fixture(t);
  const key = stateKey('shortcuts', machine, 'shortcuts');
  const workflow = { id: 'loop', label: 'Review', prompt: 'Check', mode: 'fill', workflow: {
    condition: 'Clean', steps: ['Fix'], maxIterations: 5, usePreviousReply: true,
    previousReplyPrompt: 'Start on warnings.', evaluationPrompt: 'Check for remaining warnings.'
  } };
  const simple = { id: 'simple', label: 'Reply', prompt: 'Answer' };
  a.edit('shortcuts', 'shortcuts', [workflow, simple]);
  await a.sync.tick();
  const { workflow: ignored, ...legacy } = workflow;
  const updated = { ...simple, prompt: 'New reply' };
  const oldSave = (value, opId) => b.database.request('state-push', {
    operations: [operation('shortcuts', 'shortcuts', value, opId, b.database.state.get(key).revision)]
  }, 'old-device').result[0];
  b.database.db.exec('PRAGMA recursive_triggers=ON');
  const legacyUpdate = b.database.db.prepare('UPDATE sync_entries SET value=? WHERE key=?');
  legacyUpdate.run(JSON.stringify([simple, legacy]), key);
  assert.deepEqual(b.database.state.get(key).value, [simple, workflow]);
  assert.throws(() => legacyUpdate.run(JSON.stringify([simple]), key), /Update Remote/);
  oldSave([simple, workflow], 'old-reorder');
  const partial = { ...workflow, workflow: { condition: 'Clean', steps: ['Fix'], maxIterations: 5 } };
  const previousSave = oldSave([updated, partial], 'old-workflow-editor');
  assert.deepEqual(previousSave.current.value, [updated, workflow]);
  const off = { ...partial, workflow: { ...partial.workflow, usePreviousReply: false } };
  assert.deepEqual(oldSave([off], 'turn-off').current.value[0].workflow, { ...workflow.workflow, usePreviousReply: false });
  const responseRules = { ...require('../workflow-rules.js').defaultResponseRules, retries: 0 };
  const disabled = { ...workflow, workflow: { ...workflow.workflow, usePreviousReply: false, evaluationPrompt: 'Check tests.', responseRules } };
  assert.deepEqual(oldSave([disabled, simple], 'disable').current.value, [disabled, simple]);
  const replace = b.database.db.prepare('INSERT OR REPLACE INTO sync_entries SELECT key,kind,machine,id,revision,?,writer FROM sync_entries WHERE key=?');
  b.database.db.exec(`DROP TRIGGER IF EXISTS preserve_workflow_prompts;
    CREATE TRIGGER preserve_workflow_prompts BEFORE INSERT ON sync_entries BEGIN SELECT RAISE(ABORT,'Old trigger'); END`);
  new StateDatabase(b.database.db);
  replace.run(JSON.stringify([workflow, simple]), key);
  assert.deepEqual(b.database.state.get(key).value[0].workflow, { ...workflow.workflow, responseRules });
  // A reconnecting older helper replaces its trigger and saves without response rules.
  b.database.db.exec(`DROP TRIGGER IF EXISTS preserve_workflow_prompts;
    CREATE TRIGGER preserve_workflow_prompts BEFORE INSERT ON sync_entries BEGIN SELECT 1; END`);
  replace.run(JSON.stringify([workflow, updated]), key);
  assert.deepEqual(b.database.state.get(key).value, [{ ...workflow, workflow: { ...workflow.workflow, responseRules } }, updated]);
  replace.run(JSON.stringify([disabled, simple]), key);
  const other = { ...workflow, id: 'other' };
  replace.run(JSON.stringify([other, updated, partial]), key);
  assert.deepEqual(b.database.state.get(key).value, [other, updated, disabled]);
  replace.run(JSON.stringify([updated, partial]), key);
  assert.deepEqual(b.database.state.get(key).value, [updated, disabled]);
  workflow.workflow.responseRules = responseRules;
  oldSave([simple, workflow], 'enable');
  const saved = oldSave([updated, legacy], 'old-move');
  assert.deepEqual(saved.current.value, [updated, workflow]);
  assert.throws(() => oldSave([updated], 'old-delete'), /Update Remote/);
  assert.throws(() => oldSave([{ ...legacy, prompt: 'Changed' }], 'old-edit'), /Update Remote/);
  assert.deepEqual(b.database.state.get(key), saved.current);
  await a.sync.tick();
  assert.deepEqual(a.local.get(key), [updated, workflow]);
  a.sync.capture('shortcuts', machine, 'shortcuts', [updated, legacy], false, undefined, false, { removedWorkflowIds: [workflow.id] });
  a.sync.capture('shortcuts', machine, 'shortcuts', [legacy, updated], false, undefined, false, { localShortcutMove: true });
  await a.sync.tick();
  await b.sync.tick();
  assert.deepEqual(b.local.get(key), [legacy, updated]);
});

test('older desktops see at most ten iterations and reordering preserves the full limit', async t => {
  const { a, b } = fixture(t);
  const key = stateKey('shortcuts', machine, 'shortcuts');
  const simple = { id: 'simple', label: 'Reply', prompt: 'Answer' };
  const flow = { id: 'loop', label: 'Review', prompt: 'Check', mode: 'fill', workflow: {
    condition: 'Clean', steps: ['Fix'], maxIterations: 50, usePreviousReply: false,
    previousReplyPrompt: 'Start on warnings.', evaluationPrompt: 'Check for warnings.'
  } };
  a.edit('shortcuts', 'shortcuts', [flow, simple]);
  a.restart();
  await a.sync.tick(); await b.sync.tick();
  assert.deepEqual(b.local.get(key), [flow, simple]);
  const legacy = { ...flow, workflow: { ...flow.workflow, maxIterations: 10 } };
  const saved = b.database.state.get(key);
  assert.equal(saved.value[0].workflow.maxIterations, 10);
  b.database.request('state-push', { operations: [operation('shortcuts', 'shortcuts', [simple, legacy], 'legacy', saved.revision)] }, 'old-device');
  await a.sync.tick();
  assert.deepEqual(a.local.get(key), [simple, flow]);
  a.edit('shortcuts', 'shortcuts', [simple, legacy]);
  await a.sync.tick(); await b.sync.tick();
  assert.deepEqual(b.local.get(key), [simple, legacy]);
});

test('existing extended workflows get one new revision and legacy edits use the visible limit', async t => {
  const { a, b } = fixture(t);
  const { db } = a.database;
  const key = stateKey('shortcuts', machine, 'shortcuts');
  const flow = { id: 'loop', label: 'Review', prompt: 'Check', mode: 'fill',
    workflow: { condition: 'Clean', steps: ['Fix'], maxIterations: 50, evaluationPrompt: 'Check the result.' } };
  db.exec('PRAGMA recursive_triggers=ON');
  db.prepare('INSERT INTO sync_entries VALUES(?,?,?,?,?,?,?)').run(key, 'shortcuts', machine, 'shortcuts', 1, JSON.stringify([flow]), 'previous');
  db.exec(`DROP TRIGGER preserve_workflow_prompts_v2;
    CREATE TRIGGER preserve_workflow_prompts_v2 BEFORE INSERT ON sync_entries BEGIN SELECT RAISE(ABORT,'Outdated merge'); END`);
  new StateDatabase(db);
  new StateDatabase(db);
  for (const version of [2, 3]) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS preserve_workflow_prompts_v${version} BEFORE INSERT ON sync_entries
      BEGIN SELECT RAISE(ABORT,'Reinstalled old merge'); END`);
  }
  const [entry] = a.database.request('state-pull', { cursor: 1 }, 'previous').result.entries;
  assert.equal(entry.revision, 2);
  assert.equal(entry.value[0].workflow.maxIterations, 10);
  await b.sync.tick();
  assert.deepEqual(b.local.get(key), [flow]);
  const edited = { ...flow, workflow: { condition: 'Clean', steps: ['Different task'], maxIterations: 10 } };
  a.database.request('state-push', { operations: [operation('shortcuts', 'shortcuts', [edited], 'legacy-edit', entry.revision)] }, 'previous');
  await b.sync.tick();
  assert.deepEqual(b.local.get(key)[0].workflow, { ...edited.workflow, evaluationPrompt: flow.workflow.evaluationPrompt });
});

test('a rollback followed by a v2 reconnect cannot copy a hidden limit into edited steps', t => {
  const { a } = fixture(t);
  const { db, state } = a.database;
  const key = stateKey('shortcuts', machine, 'shortcuts');
  const flow = { id: 'loop', label: 'Review', prompt: 'Check', mode: 'fill',
    workflow: { condition: 'Clean', steps: ['Fix'], maxIterations: 50, evaluationPrompt: 'Verify' } };
  state.request('state-push', { operations: [operation('shortcuts', 'shortcuts', [flow])] }, 'current');
  // v3 drops the reservation, then v2 restores missing prompts with a whole-object merge.
  db.exec(`DROP TRIGGER preserve_workflow_prompts_v2;
    CREATE TRIGGER preserve_workflow_prompts_v2 BEFORE INSERT ON sync_entries
    WHEN NEW.kind='shortcuts' AND json_type(NEW.value,'$[0].workflow.evaluationPrompt') IS NULL
    BEGIN
      INSERT OR REPLACE INTO sync_entries SELECT key,kind,machine,id,NEW.revision,
        json_set(NEW.value,'$[0]',json_patch(value->0,NEW.value->0)),NEW.writer FROM sync_entries WHERE key=NEW.key;
      SELECT RAISE(IGNORE) WHERE changes()>0;
    END;`);
  const legacy = { ...flow, workflow: { condition: 'Clean', steps: ['Fix'], maxIterations: 10 } };
  const replace = db.prepare('INSERT OR REPLACE INTO sync_entries VALUES(?,?,?,?,?,?,?)');
  replace.run(key, 'shortcuts', machine, 'shortcuts', 2, JSON.stringify([legacy]), 'legacy');
  assert.equal(state.get(key).value[0].workflow.maxIterationsV2, 50);
  const explicit = { ...legacy, workflow: { ...legacy.workflow, steps: ['Review again'], maxIterationsV2: 50 } };
  replace.run(key, 'shortcuts', machine, 'shortcuts', 3, JSON.stringify([explicit]), 'previous');
  assert.equal(state.get(key).value[0].workflow.maxIterationsV2, 50);
  explicit.workflow.evaluationPrompt = 'Verify';
  explicit.workflow.steps = ['Check again'];
  replace.run(key, 'shortcuts', machine, 'shortcuts', 4, JSON.stringify([explicit]), 'previous');
  assert.deepEqual(state.get(key).value, [explicit]);
  legacy.workflow.steps = ['Different task'];
  replace.run(key, 'shortcuts', machine, 'shortcuts', 5, JSON.stringify([legacy]), 'legacy');
  assert.deepEqual(state.get(key).value[0].workflow, { ...legacy.workflow, evaluationPrompt: 'Verify', maxIterationsV2: 10 });
  // v2 merges the first workflow's prompt while the second only needs its hidden limit restored.
  const other = { ...legacy, id: 'other' };
  const extended = { ...other, workflow: { ...other.workflow, maxIterationsV2: 50 } };
  const editPair = revision => {
    replace.run(key, 'shortcuts', machine, 'shortcuts', revision, JSON.stringify([explicit, extended]), 'previous');
    replace.run(key, 'shortcuts', machine, 'shortcuts', revision + 1, JSON.stringify([legacy, other]), 'legacy');
    assert.deepEqual(state.get(key).value, [{ ...legacy, workflow: { ...legacy.workflow, evaluationPrompt: 'Verify', maxIterationsV2: 10 } }, extended]);
  };
  editPair(6);
  db.exec('DROP TRIGGER mark_workflow_limits');
  editPair(8);
});

test('offline shortcut edits rebase only across an equivalent migration revision', async t => {
  const { a, b } = fixture(t);
  const { db } = a.database;
  const key = stateKey('shortcuts', machine, 'shortcuts');
  const flow = { id: 'loop', label: 'Review', prompt: 'Check', mode: 'fill',
    workflow: { condition: 'Clean', steps: ['Fix'], maxIterations: 50 } };
  db.prepare('INSERT INTO sync_entries VALUES(?,?,?,?,?,?,?)').run(key, 'shortcuts', machine, 'shortcuts', 1, JSON.stringify([flow]), 'old');
  await a.sync.tick(); await b.sync.tick();
  const edited = { ...flow, label: 'Offline edit' };
  a.edit('shortcuts', 'shortcuts', [edited]);
  b.edit('shortcuts', 'shortcuts', [{ ...flow, label: 'Other edit' }]);
  new StateDatabase(db);
  await a.sync.tick();
  assert.deepEqual(a.sync.conflicts(), []);
  a.restart();
  await a.sync.tick(); await b.sync.tick();
  assert.deepEqual(b.sync.conflicts()[0].remote.value, [edited]);
  assert.equal(a.sync.state.pending.length, 0);
});

test('a valid 1 MiB shortcut list stays readable when compatibility fields would exceed the limit', async t => {
  const { a, b } = fixture(t);
  const { db } = a.database;
  const key = stateKey('shortcuts', machine, 'shortcuts');
  const flows = Array.from({ length: 5 }, (_, i) => ({ id: String(i), label: 'Review', prompt: 'Check', mode: 'fill',
    workflow: { condition: 'Clean', steps: Array(10).fill('a'.repeat(20000)), maxIterations: 50 } }));
  for (const flow of flows) flow.prompt += 'x'.repeat(Math.min(19000, 1048576 - Buffer.byteLength(JSON.stringify(flows))));
  const raw = JSON.stringify(flows);
  assert.equal(Buffer.byteLength(raw), 1048576);
  db.prepare('INSERT INTO sync_entries VALUES(?,?,?,?,?,?,?)').run(key, 'shortcuts', machine, 'shortcuts', 1, raw, 'old');
  new StateDatabase(db);
  assert.equal(a.database.state.get(key).revision, 1);
  await a.sync.tick();
  const { normalizeShortcuts } = require('../preferences.cjs');
  flows[0].label = 'Edited';
  a.edit('shortcuts', 'shortcuts', normalizeShortcuts(flows));
  await a.sync.tick(); await b.sync.tick();
  assert.deepEqual(a.sync.queueErrors(), []);
  assert.deepEqual(b.local.get(key), flows);
  // Make room for the compatibility fields, then lower the limit as the list fills up.
  const smaller = structuredClone(flows);
  smaller[1].prompt = 'Short';
  a.edit('shortcuts', 'shortcuts', smaller);
  await a.sync.tick();
  assert.equal(a.database.state.get(key).value[0].workflow.maxIterationsV2, 50);
  flows[0].workflow.maxIterations = 10;
  const almostFull = structuredClone(flows);
  almostFull[1].prompt = almostFull[1].prompt.slice(76);
  a.edit('shortcuts', 'shortcuts', normalizeShortcuts(almostFull));
  // Previous versions saved raw overflow lists without an explicit limit flag.
  delete a.sync.state.pending[0].explicitWorkflowLimits;
  a.sync.savePending();
  a.restart();
  await a.sync.tick(); await b.sync.tick();
  assert.deepEqual(b.local.get(key), almostFull);
  a.edit('shortcuts', 'shortcuts', smaller);
  await a.sync.tick();
  a.edit('shortcuts', 'shortcuts', normalizeShortcuts(flows));
  a.restart();
  await a.sync.tick(); await b.sync.tick();
  assert.deepEqual(a.sync.queueErrors(), []);
  assert.deepEqual(b.local.get(key), flows);
  // Existing encoded rows at the size limit have no room for real-number markers.
  const unmarked = flows.map(storedShortcut);
  unmarked[1].prompt = unmarked[1].prompt.slice(Buffer.byteLength(JSON.stringify(unmarked)) - 1048576);
  db.prepare('INSERT OR REPLACE INTO sync_entries VALUES(?,?,?,?,?,?,?)').run(key, 'shortcuts', machine, 'shortcuts', 100, JSON.stringify(unmarked), 'previous');
  const row = () => db.prepare('SELECT rowid FROM sync_entries WHERE key=?').get(key).rowid;
  const before = row();
  new StateDatabase(db);
  assert.equal(row(), before);
  flows[0].label += '!';
  assert.throws(() => normalizeShortcuts(flows), /1 MiB/);
});

test('keeping a local shortcut edit preserves a workflow added on another computer', async t => {
  const { a, b } = fixture(t);
  const key = stateKey('shortcuts', machine, 'shortcuts');
  const original = { id: 'simple', label: 'Run', prompt: 'Test' };
  const changed = { ...original, prompt: 'Run tests' };
  const flow = { id: 'loop', label: 'Review', prompt: 'Check', mode: 'fill', workflow: { condition: 'Clean', steps: ['Fix'], maxIterations: 5 } };
  a.edit('shortcuts', 'shortcuts', [original]);
  await a.sync.tick(); await b.sync.tick();
  a.edit('shortcuts', 'shortcuts', [original, flow]);
  b.edit('shortcuts', 'shortcuts', [changed]);
  await a.sync.tick(); await b.sync.tick();
  await b.sync.resolve(key, 'local', b.sync.conflicts()[0].version);
  await b.sync.tick(); await a.sync.tick();
  assert.deepEqual(b.sync.queueErrors(), []);
  assert.deepEqual(b.local.get(key), [changed, flow]);
  assert.deepEqual(a.local.get(key), [changed, flow]);
  const edited = { ...changed, label: 'Edited here' };
  a.edit('shortcuts', 'shortcuts', [{ ...flow, id: changed.id }, flow]);
  b.edit('shortcuts', 'shortcuts', [edited, flow]);
  await a.sync.tick(); await b.sync.tick();
  await b.sync.resolve(key, 'local', b.sync.conflicts()[0].version);
  await b.sync.tick(); await a.sync.tick();
  assert.deepEqual(b.sync.queueErrors(), []);
  assert.deepEqual(a.local.get(key), [edited, flow]);
});

test('upgraded pending shortcut edits and reorders cannot drop unrelated workflows', async t => {
  const { a, b } = fixture(t);
  const key = stateKey('shortcuts', machine, 'shortcuts');
  const legacy = { id: 'loop', label: 'Review', prompt: 'Check', mode: 'fill' };
  const flow = { ...legacy, workflow: { condition: 'Clean', steps: ['Fix'], maxIterations: 5 } };
  const second = { ...flow, id: 'second' };
  const simple = { id: 'simple', label: 'Reply', prompt: 'Answer' };
  a.edit('shortcuts', 'shortcuts', [flow, second]);
  await a.sync.tick(); await b.sync.tick();
  b.edit('shortcuts', 'shortcuts', [legacy, { ...legacy, id: 'second' }, simple]);
  b.restart();
  b.sync.capture('shortcuts', machine, 'shortcuts', [simple, legacy, { ...legacy, id: 'second' }], false, undefined, false, { localShortcutMove: true });
  await b.sync.tick();
  assert.deepEqual(b.local.get(key), [simple, flow, second]);
  assert.deepEqual(a.database.state.get(key).value, [simple, flow, second]);
  b.sync.capture('shortcuts', machine, 'shortcuts', [simple, legacy], false, undefined, false, { removedWorkflowIds: [second.id] });
  await b.sync.tick(); await a.sync.tick();
  assert.deepEqual(a.local.get(key), [simple, flow]);
  const op = operation('shortcuts', 'shortcuts', [simple, legacy], 'old-boolean', a.database.state.get(key).revision);
  const [result] = a.database.request('state-push', { operations: [{ ...op, workflowAware: true }] }, 'previous-version').result;
  assert.deepEqual(result.current.value, [simple, flow]);
});

test('incoming application failures retain remote records while healthy sync and explicit retries continue', async t => {
  const { a, b } = fixture(t), failed = stateKey('note', machine, 'fails-locally'), healthy = stateKey('note', machine, 'healthy');
  a.edit('note', 'fails-locally', 'Shared note to retry');
  a.edit('note', 'healthy', 'Other shared note');
  await a.sync.tick();
  const apply = b.sync.apply;
  b.sync.apply = (entry, ...args) => {
    if (entry.key === failed) throw new Error('Local note storage unavailable');
    return apply(entry, ...args);
  };
  b.edit('note', 'other-local', 'Keep sending my changes');
  await b.sync.tick(); await a.sync.tick();
  assert.equal(b.local.get(healthy), 'Other shared note');
  assert.equal(a.local.get(stateKey('note', machine, 'other-local')), 'Keep sending my changes');
  assert.equal(b.sync.state.entries[failed], undefined);
  assert.equal(b.sync.state.applyErrors[failed].entry.value, 'Shared note to retry');
  assert.deepEqual(b.sync.queueErrors().map(error => [error.key, error.message]), [[failed, 'Local note storage unavailable']]);
  assert.equal(b.sync.error, null);
  b.restart();
  assert.equal(b.sync.queueErrors()[0].key, failed);
  b.sync.retry(failed); await b.sync.tick();
  assert.equal(b.local.get(failed), 'Shared note to retry');
  assert.deepEqual(b.sync.queueErrors(), []);
  b.restart(); assert.deepEqual(b.sync.queueErrors(), []);
});

test('a late incoming application failure cannot overwrite a newer successfully applied revision', async t => {
  const { b } = fixture(t), sync = b.sync, key = stateKey('note', machine, 'latest');
  sync.load();
  const apply = sync.apply;
  let rejectOld;
  sync.apply = (entry, ...args) => entry.revision === 1 ? new Promise((resolve, reject) => { rejectOld = reject; }) : apply(entry, ...args);
  const entry = { key, machine, kind: 'note', id: 'latest', revision: 1, value: 'Old note' };
  const old = sync.applyIncoming(entry);
  await sync.applyIncoming({ ...entry, revision: 2, value: 'Latest note' });
  rejectOld(new Error('Old application failed')); await old;
  assert.equal(sync.state.entries[key].value, 'Latest note');
  assert.equal(b.local.get(key), 'Latest note');
  assert.deepEqual(sync.queueErrors(), []);
});

test('a recovered incoming error is cleared durably even while its older checkpoint is writing', async t => {
  const { b } = fixture(t), sync = b.sync;
  sync.load();
  const key = stateKey('note', machine, 'recovered'), entry = { key, machine, kind: 'note', id: 'recovered', revision: 1, value: 'Remote note' };
  const apply = sync.apply;
  sync.apply = () => { throw new Error('Local storage unavailable'); };
  await sync.applyIncoming(entry); await sync.saveAsync();
  assert.equal(sync.queueErrors().length, 1);
  const older = sync.saveAsync();
  sync.apply = apply;
  await sync.applyIncoming(entry); await older;
  assert.equal(sync.dirty, true);
  b.restart();
  assert.deepEqual(b.sync.queueErrors(), []);
});

test('incoming retries prioritize never-attempted entries ahead of persistent failures', async t => {
  const { b } = fixture(t), sync = b.sync;
  sync.load();
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  sync.state.applyErrors = {};
  for (let index = 0; index < 100; index++) {
    const id = String(index), key = stateKey('note', machine, id);
    const entry = { key, kind: 'note', machine, id, revision: index + 1, value: 'Remote note' };
    sync.state.applyErrors[key] = { revision: entry.revision, message: 'Still unavailable', entry };
  }
  const attempted = [];
  sync.apply = entry => {
    attempted.push(Number(entry.id));
    if (Number(entry.id) < 80) throw new Error('Still unavailable');
  };
  for (let tick = 0; tick < 5; tick++) { await sync.tick(); now += 15000; }
  assert.equal(new Set(attempted).size, 100);
  assert.equal(sync.queueErrors().length, 80);
});

test('an edit of an unapplied remote value requires a conflict choice before replacing it', async t => {
  const { a, b } = fixture(t), id = 'unobserved-note', key = stateKey('note', machine, id);
  a.edit('note', id, 'Unapplied remote version'); await a.sync.tick();
  const apply = b.sync.apply;
  b.sync.apply = (entry, ...args) => {
    if (entry.key === key) throw new Error('Local storage unavailable');
    return apply(entry, ...args);
  };
  await b.sync.tick();
  b.edit('note', id, 'New local version'); await b.sync.tick();
  assert.equal(b.sync.conflicts()[0].remote.value, 'Unapplied remote version');
  assert.equal(b.sync.conflicts()[0].local, 'New local version');
  b.sync.apply = apply;
  await b.sync.resolve(key, 'local', b.sync.conflicts()[0].version);
  await b.sync.tick(); await a.sync.tick();
  assert.equal(a.local.get(key), 'New local version');
  assert.deepEqual(b.sync.conflicts(), []);
  assert.deepEqual(b.sync.queueErrors(), []);
});

test('failed revisions remain separate from the last applied revision on disk and across upgrades', async t => {
  const { a, b } = fixture(t), id = 'rollback-note', key = stateKey('note', machine, id);
  a.edit('note', id, 'Previously applied'); await a.sync.tick(); await b.sync.tick();
  const applied = b.sync.state.entries[key];
  a.edit('note', id, 'Unseen remote edit'); await a.sync.tick();
  b.sync.apply = () => { throw new Error('Disk full'); };
  await b.sync.tick();
  const file = b.sync.file, saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.entries[key], applied);
  const failed = saved.applyErrors[key];
  assert.equal(failed.entry.value, 'Unseen remote edit');
  const [oldClient] = b.database.request('state-push', { operations: [operation('note', id, 'Offline edit on an older build', 'rollback-edit', saved.entries[key].revision)] }, 'computer-old').result;
  assert.equal(oldClient.conflict, true);
  assert.equal(oldClient.current.value, 'Unseen remote edit');
  b.restart();
  assert.deepEqual(b.sync.queueErrors().map(error => error.key), [key]);
  // Previous versions stored the failed revision in entries.
  saved.entries[key] = failed.entry;
  delete failed.entry;
  fs.writeFileSync(file, JSON.stringify(saved));
  b.restart(); b.sync.load();
  assert.equal(b.sync.state.entries[key], undefined);
  assert.equal(b.sync.queueErrors()[0].key, key);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries[key], undefined);
  await b.sync.hydrate();
  assert.equal(b.local.get(key), 'Unseen remote edit');
  assert.deepEqual(b.sync.queueErrors(), []);
});

test('older builds can pull failed revisions while new builds keep their download checkpoint', async t => {
  const { a, b } = fixture(t), id = 'legacy-retry', key = stateKey('note', machine, id);
  a.edit('note', id, 'Initial'); await a.sync.tick(); await b.sync.tick();
  a.edit('note', id, 'Retry me'); a.edit('note', 'healthy-after', 'Healthy');
  await a.sync.tick();
  const apply = b.sync.apply;
  b.sync.apply = (entry, ...args) => {
    if (entry.key === key) throw new Error('Disk full');
    return apply(entry, ...args);
  };
  await b.sync.tick();
  const file = b.sync.file, saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.cursor, saved.applyErrors[key].revision - 1);
  assert.equal(saved.pullCursor, b.sync.state.cursor);
  const legacyPage = b.database.request('state-pull', { cursor: saved.cursor }, 'older-build').result;
  assert.equal(legacyPage.entries.find(entry => entry.key === key).value, 'Retry me');

  // Migrate snapshots from the first release that separated failed entries.
  b.restart();
  const previousFormat = { ...saved, cursor: saved.pullCursor };
  delete previousFormat.pullCursor;
  fs.writeFileSync(file, JSON.stringify(previousFormat));
  b.sync.load();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).cursor, saved.cursor);
  assert.equal(b.sync.state.cursor, saved.pullCursor);
  b.calls.length = 0;
  await b.sync.tick();
  assert.equal(b.calls.find(call => call.method === 'state-pull').args.cursor, saved.pullCursor);
  assert.equal(b.local.get(key), 'Retry me');
  const recovered = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(recovered.cursor, saved.pullCursor);
  assert.equal(recovered.pullCursor, undefined);
});

test('an offline edit after a successful legacy replay keeps the recovered revision', async t => {
  const { a, b } = fixture(t), id = 'legacy-recovered-note', key = stateKey('note', machine, id);
  a.edit('note', id, 'Initial'); await a.sync.tick(); await b.sync.tick();
  a.edit('note', id, 'Recovered'); await a.sync.tick();
  b.sync.apply = () => { throw new Error('Disk full'); };
  await b.sync.tick();
  const file = b.sync.file, saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const page = b.database.request('state-pull', { cursor: saved.cursor }, 'legacy-client').result;
  const recovered = page.entries.find(entry => entry.key === key);
  // Older builds apply the page and save the entry, but retain unknown fields.
  saved.entries[key] = recovered; saved.cursor = page.cursor;
  b.local.set(key, recovered.value);
  b.restart(); fs.writeFileSync(file, JSON.stringify(saved));
  b.shared.enabled = false;
  b.edit('note', id, 'Offline edit after recovery');
  assert.equal(b.sync.state.pending[0].base, recovered.revision);
  assert.deepEqual(b.sync.queueErrors(), []);
  b.shared.enabled = true; await b.sync.tick(); await a.sync.tick();
  assert.deepEqual(b.sync.conflicts(), []);
  assert.equal(a.local.get(key), 'Offline edit after recovery');
});

test('retry skips entries repaired by hydration while another retry is awaiting completion', async t => {
  const { b } = fixture(t), sync = b.sync;
  sync.load();
  const entries = ['slow', 'repaired'].map((id, index) => ({ key: stateKey('note', machine, id), kind: 'note', machine, id, revision: index + 1, value: id }));
  sync.apply = () => { throw new Error('Disk full'); };
  for (const entry of entries) { await sync.applyIncoming(entry); sync.applyRetries.delete(entry.key); }
  let release, retryStarted;
  const started = new Promise(resolve => { retryStarted = resolve; });
  let repairedCalls = 0;
  sync.apply = entry => {
    if (entry.id === 'slow' && !release) return new Promise((resolve, reject) => { release = () => reject(new Error('Old retry failed')); retryStarted(); });
    if (entry.id === 'repaired' && ++repairedCalls > 1) throw new Error('Unexpected duplicate retry');
    return true;
  };
  const tick = sync.tick();
  await started;
  await sync.hydrate();
  release(); await tick;
  assert.equal(repairedCalls, 1);
  assert.deepEqual(sync.queueErrors(), []);
});

test('conversation markers synchronize both ways and stay scoped to their machine and message', async t => {
  const { a, b } = fixture(t);
  const pin = stateKey('pin', machine, 'chat-a'), unread = stateKey('unread', machine, 'chat-a');
  const message = { itemId: 'item-a', turnId: 'turn-a', preview: 'Remember this response' };
  a.edit('pin', 'chat-a', true); a.edit('unread', 'chat-a', true);
  a.edit('completion', 'chat-a', 'completed'); a.edit('messagePin', 'chat-a:item-a', message);
  a.edit('pin', 'chat-a', false, false, 'access:another-host:22');
  await a.sync.tick(); await b.sync.tick();
  assert.equal(b.local.get(pin), true); assert.equal(b.local.get(unread), true);
  assert.equal(b.local.get(stateKey('completion', machine, 'chat-a')), 'completed');
  assert.deepEqual(b.local.get(stateKey('messagePin', machine, 'chat-a:item-a')), message);
  assert.equal(b.local.get(stateKey('pin', 'access:another-host:22', 'chat-a')), false);
  b.edit('pin', 'chat-a', false); b.edit('unread', 'chat-a', false); b.edit('messagePin', 'chat-a:item-a', null);
  await b.sync.tick(); await a.sync.tick();
  assert.equal(a.local.get(pin), false); assert.equal(a.local.get(unread), false);
  assert.equal(a.local.get(stateKey('messagePin', machine, 'chat-a:item-a')), null);
  assert.equal(a.sync.pending(), false); assert.equal(b.sync.pending(), false);
});

test('shared bookmark writes validate order while accepting legacy bookmarks and deletions', t => {
  const { a } = fixture(t);
  const id = JSON.stringify(['chat', 'item']);
  const bookmark = { itemId: 'item', turnId: 'turn', preview: 'Bookmark' };
  const save = (value, opId) => a.database.request('state-push', { operations: [operation('messagePin', id, value, opId)] }, 'computer-a').result[0];
  const first = save(bookmark, 'legacy');
  assert.deepEqual(first.current.value, bookmark);
  for (const pinOrder of [null, '10', -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => save({ ...bookmark, pinOrder }, 'invalid'), /Invalid synced bookmark order/);
  }
  const latest = save({ ...bookmark, pinOrder: Number.MAX_SAFE_INTEGER }, 'max');
  assert.equal(latest.revision, first.revision + 1);
  assert.equal(latest.current.value.pinOrder, Number.MAX_SAFE_INTEGER);
  assert.equal(save(null, 'unpin').current.value, null);
});

test('replayed sync mutations return their original receipt without overwriting a newer value', t => {
  const { a, b } = fixture(t);
  const original = operation('pin', 'chat-a', true, 'stable-operation');
  const first = a.database.request('state-push', { operations: [original] }, 'computer-a').result[0];
  const changed = b.database.request('state-push', { operations: [operation('pin', 'chat-a', false, 'newer-operation')] }, 'computer-b').result[0];
  const replayed = a.database.request('state-push', { operations: [original] }, 'computer-a').result[0];
  assert.equal(replayed.revision, first.revision);
  assert.equal(replayed.current.revision, changed.revision); assert.equal(replayed.current.value, false);
  const page = b.database.request('state-pull', { cursor: 0 }, 'computer-b').result;
  assert.equal(page.entries.length, 1); assert.equal(page.cursor, changed.revision);
  assert.throws(() => a.database.request('state-push', { operations: [operation('pin', 'chat-b', true, original.opId)] }, 'computer-a'), /identity was reused/);
  assert.equal(a.database.request('state-pull', { cursor: changed.revision }, 'computer-a').result.entries.length, 0);
});

test('state-get reads one current shared entry without uploads and validates its complete identity', t => {
  const { a, b } = fixture(t);
  assert.equal(a.database.request('state-get', { kind: 'history', machine, id: 'missing' }, 'computer-a').result, null);
  const op = operation('note', 'direct-read', 'First value');
  const [first] = a.database.request('state-push', { operations: [op] }, 'computer-a').result;
  const [next] = b.database.request('state-push', { operations: [operation('note', 'direct-read', 'Latest value', 'updated-read', first.revision)] }, 'computer-b').result;
  const read = a.database.request('state-get', { kind: 'note', machine, id: op.id }, 'computer-a').result;
  assert.equal(read.revision, next.revision); assert.equal(read.value, 'Latest value');
  assert.equal(read.key, stateKey('note', machine, op.id));
  for (const change of [{ kind: 'unknown' }, { machine: 'invalid-machine' }, { id: '' }, { id: 'bad\0id' }]) assert.throws(() => a.database.request('state-get', { kind: 'note', machine, id: op.id, ...change }, 'computer-a'), /Invalid synced conversation identity/);
  assert.deepEqual(a.calls, []);
});

test('stale read markers adopt newer remote unread and completion state without creating draft conflicts', async t => {
  const { a, b } = fixture(t);
  a.edit('unread', 'chat-a', true); a.edit('completion', 'chat-a', 'completed');
  await a.sync.tick(); await b.sync.tick();
  a.edit('unread', 'chat-a', false); a.edit('completion', 'chat-a', null);
  b.edit('unread', 'chat-a', false); b.edit('completion', 'chat-a', 'failed'); await b.sync.tick();
  b.edit('unread', 'chat-a', true); await b.sync.tick(); await a.sync.tick();
  assert.equal(a.local.get(stateKey('unread', machine, 'chat-a')), true);
  assert.equal(a.local.get(stateKey('completion', machine, 'chat-a')), 'failed');
  assert.equal(a.sync.pending(), false); assert.equal(a.sync.conflicts().length, 0);
});

test('concurrent draft edits preserve both versions until an explicit local or remote resolution', async t => {
  const { a, b } = fixture(t), key = stateKey('draft', machine, 'chat-a');
  a.edit('draft', 'chat-a', draft('Starting draft')); await a.sync.tick(); await b.sync.tick();
  a.edit('draft', 'chat-a', draft('Typed on computer A'));
  b.edit('draft', 'chat-a', draft('Typed on computer B'));
  await a.sync.tick(); await b.sync.tick();
  assert.equal(b.local.get(key).text, 'Typed on computer B');
  assert.equal(b.sync.conflicts()[0].local.text, 'Typed on computer B');
  assert.equal(b.sync.conflicts()[0].remote.value.text, 'Typed on computer A');
  b.restart(); await b.sync.hydrate();
  assert.equal(b.local.get(key).text, 'Typed on computer B');
  assert.equal(b.sync.conflicts().length, 1);
  await b.sync.resolve(key, 'local'); await b.sync.tick(); await a.sync.tick();
  assert.equal(a.local.get(key).text, 'Typed on computer B'); assert.equal(b.sync.conflicts().length, 0);
  a.edit('draft', 'chat-a', draft('Keep computer A'));
  b.edit('draft', 'chat-a', draft('Discard this conflicting edit'));
  await a.sync.tick(); await b.sync.tick(); await b.sync.resolve(key, 'remote');
  assert.equal(b.local.get(key).text, 'Keep computer A'); assert.equal(b.sync.pending(), false);
});

test('older inherited effort values compare equal without rewriting the shared draft', async t => {
  const { a, b } = fixture(t), id = 'inherited-draft';
  const legacy = { ...draft('Shared draft'), effort: 'low', inheritEffort: true };
  const [original] = a.database.request('state-push', { operations: [operation('draft', id, legacy)] }, 'computer-a').result;

  b.edit('draft', id, { ...legacy, effort: 'high' }, true);
  await b.sync.tick();
  assert.deepEqual(b.sync.conflicts(), []);
  b.edit('draft', id, { ...legacy, effort: 'high' });
  assert.equal(b.sync.pending(), false);
  assert.equal(a.database.request('state-get', { kind: 'draft', machine, id }, 'computer-a').result.revision, original.revision);

  const edited = { ...legacy, text: 'New draft text' };
  b.edit('draft', id, edited);
  const [queued] = b.sync.state.pending;
  b.edit('draft', id, { ...edited, effort: 'high' });
  assert.deepEqual(b.sync.state.pending, [queued]);
  await b.sync.tick(); await a.sync.tick();
  assert.deepEqual(a.local.get(stateKey('draft', machine, id)), { ...edited, effort: '' });
});

test('restart skips unsent inherited-only writes and preserves real edits and sent operations', async t => {
  const { a, b } = fixture(t);
  const baseline = { ...draft('Shared draft'), inheritEffort: true };
  const noEdit = 'legacy-inherited-only', edited = 'legacy-text-edit', sent = 'legacy-sent';
  for (const id of [noEdit, edited, sent]) a.edit('draft', id, baseline);
  await a.sync.tick(); await b.sync.tick();

  const addOldWrite = (id, value) => {
    const key = stateKey('draft', machine, id);
    const op = { ...operation('draft', id, value, 'queued-' + id, a.sync.state.entries[key].revision), key };
    a.sync.state.pending.push(op);
    return op;
  };
  addOldWrite(noEdit, { ...baseline, effort: 'low' });
  addOldWrite(edited, { ...baseline, effort: 'low', text: 'Real queued edit' });
  const sentWrite = addOldWrite(sent, { ...baseline, effort: 'low' });
  sentWrite.sent = true;
  a.sync.savePending();

  a.restart();
  a.sync.load();
  assert.deepEqual(a.sync.state.pending.map(op => [op.id, op.value.effort]), [[edited, ''], [sent, 'low']]);
  assert.equal(a.sync.state.pending[1].opId, sentWrite.opId);

  await a.sync.tick();
  b.edit('draft', noEdit, { ...baseline, text: 'Edited before pulling again' });
  await b.sync.tick(); await a.sync.tick();
  assert.deepEqual(b.sync.conflicts(), []);
  assert.equal(a.local.get(stateKey('draft', machine, noEdit)).text, 'Edited before pulling again');
  assert.equal(a.local.get(stateKey('draft', machine, edited)).text, 'Real queued edit');
});

test('a stale draft clear cannot erase a newer remote draft without explicit conflict resolution', async t => {
  const { a, b } = fixture(t), key = stateKey('draft', machine, 'chat-a');
  a.edit('draft', 'chat-a', draft('Original text')); await a.sync.tick(); await b.sync.tick();
  a.edit('draft', 'chat-a', null); b.edit('draft', 'chat-a', draft('New text on computer B'));
  await b.sync.tick(); await a.sync.tick();
  assert.equal(a.local.get(key), null); assert.equal(b.local.get(key).text, 'New text on computer B');
  const conflict = a.sync.conflicts()[0];
  assert.equal(conflict.local, null); assert.equal(conflict.remote.value.text, 'New text on computer B');
  await a.sync.resolve(key, 'local'); await a.sync.tick(); await b.sync.tick();
  assert.equal(a.local.get(key), null); assert.equal(b.local.get(key), null);
  assert.equal(b.sync.entries('draft', machine).length, 0);
});

test('a remote clear does not silently overwrite newer local typing', async t => {
  const { a, b } = fixture(t), key = stateKey('draft', machine, 'chat-a');
  a.edit('draft', 'chat-a', draft('Original text')); await a.sync.tick(); await b.sync.tick();
  a.edit('draft', 'chat-a', null); b.edit('draft', 'chat-a', draft('Still typing locally'));
  await a.sync.tick(); await b.sync.tick();
  assert.equal(b.local.get(key).text, 'Still typing locally');
  assert.equal(b.sync.conflicts()[0].remote.value, null);
  await b.sync.resolve(key, 'remote');
  assert.equal(b.local.get(key), null); assert.equal(b.sync.pending(), false);
});

test('seeding an older local draft preserves an existing shared draft as an explicit conflict', async t => {
  const { a, b } = fixture(t), key = stateKey('draft', machine, 'chat-a');
  a.edit('draft', 'chat-a', draft('Already shared')); await a.sync.tick();
  b.edit('draft', 'chat-a', draft('Older unsynced local draft'), true); await b.sync.tick();
  assert.equal(b.local.get(key).text, 'Older unsynced local draft');
  assert.equal(b.sync.conflicts()[0].remote.value.text, 'Already shared');
  await b.sync.resolve(key, 'remote');
  assert.equal(b.local.get(key).text, 'Already shared'); assert.equal(b.sync.pending(), false);
});

test('lost mutation acknowledgements and subsequent typing survive restart without duplicate writes', async t => {
  const { a, b } = fixture(t), key = stateKey('draft', machine, 'chat-a');
  const call = a.shared.bridge.call;
  a.shared.bridge.call = async (method, args) => { const result = await call(method, args); if (method === 'state-push') throw new Error('Acknowledgement lost'); return result; };
  a.edit('draft', 'chat-a', draft('Already committed remotely'));
  await assert.rejects(a.sync.tick(), /Acknowledgement lost/);
  const firstId = a.sync.state.pending[0].opId;
  a.edit('draft', 'chat-a', draft('Typed after the lost acknowledgement'));
  a.restart(); a.shared.bridge.call = call;
  assert.equal(a.sync.pending(), true); assert.equal(a.sync.state.pending[0].opId, firstId);
  await a.sync.tick();
  assert.equal(a.local.get(key).text, 'Typed after the lost acknowledgement');
  await a.sync.tick(); await b.sync.tick();
  assert.equal(b.local.get(key).text, 'Typed after the lost acknowledgement');
  assert.equal(a.sync.pending(), false);
  const written = a.calls.filter(call => call.method === 'state-push').flatMap(call => call.args.operations.map(op => op.opId));
  assert.equal(written.length, 3); assert.equal(new Set(written).size, 2);
});

test('draft images require uploaded matching checksums and reach another client intact', async t => {
  const { a, b } = fixture(t), bytes = Buffer.from('Fixture image bytes 世界🙂'), digest = hash(bytes);
  const image = { hash: digest, name: 'fixture.png', mime: 'image/png' };
  const value = { ...draft('With an attachment'), images: [image] };
  assert.throws(() => a.database.request('state-push', { operations: [operation('draft', 'missing-attachment', value)] }, 'computer-a'), /Upload draft attachments/);
  assert.throws(() => a.database.request('blob-put', { hash: digest, data: Buffer.from('wrong data').toString('base64') }, 'computer-a'), /checksum/);
  assert.throws(() => a.database.request('blob-get', { hash: digest }, 'computer-a'), /not found/);
  assert.equal(a.sync.keepBlob(bytes), digest);
  a.edit('draft', 'chat-a', value); await a.sync.tick(); await b.sync.tick();
  const restored = await b.sync.images(value);
  assert.deepEqual(Buffer.from(restored[0].url.split(',')[1], 'base64'), bytes);
  assert.equal(restored[0].name, image.name);
  assert.ok(a.calls.findIndex(call => call.method === 'blob-put') < a.calls.findIndex(call => call.method === 'state-push'));
});

test('a corrupted attachment download cannot overwrite the receiving client\'s local state', async t => {
  const { a, b } = fixture(t), bytes = Buffer.from('Correct attachment'), digest = a.sync.keepBlob(bytes);
  const key = stateKey('draft', machine, 'chat-a');
  const value = { ...draft('Remote attachment'), images: [{ hash: digest, mime: 'image/png', name: 'fixture.png' }] };
  a.edit('draft', 'chat-a', value); a.edit('note', 'healthy-note', 'Other incoming note'); await a.sync.tick();
  b.local.set(key, draft('Existing local draft'));
  const call = b.shared.bridge.call;
  b.shared.bridge.call = (method, args) => method === 'blob-get' ? Promise.resolve({ data: Buffer.from('Corrupted in transit').toString('base64') }) : call(method, args);
  await b.sync.tick();
  assert.equal(b.local.get(key).text, 'Existing local draft');
  assert.equal(fs.existsSync(b.sync.blobFile(digest)), false);
  assert.equal(b.local.get(stateKey('note', machine, 'healthy-note')), 'Other incoming note');
  assert.match(b.sync.queueErrors().find(error => error.key === key).message, /checksum/);
  b.restart(); assert.match(b.sync.queueErrors().find(error => error.key === key).message, /checksum/);
  b.shared.bridge.call = call; b.sync.retry(key); await b.sync.tick();
  assert.equal(b.local.get(key).text, value.text);
  assert.deepEqual(b.sync.queueErrors(), []);
});

test('an existing cached attachment is checksum-verified before being applied', async t => {
  const { a, b } = fixture(t), bytes = Buffer.from('Original cached attachment'), digest = a.sync.keepBlob(bytes);
  const key = stateKey('draft', machine, 'chat-a');
  const value = { ...draft('Remote attachment'), images: [{ hash: digest, mime: 'image/png', name: 'fixture.png' }] };
  a.edit('draft', 'chat-a', value); await a.sync.tick();
  fs.mkdirSync(path.dirname(b.sync.blobFile(digest)), { recursive: true });
  fs.writeFileSync(b.sync.blobFile(digest), 'Truncated cache contents');
  await b.sync.tick();
  assert.equal(b.local.has(key), false);
  assert.equal(fs.existsSync(b.sync.blobFile(digest)), false);
  assert.match(b.sync.queueErrors().find(error => error.key === key).message, /checksum/);
  const now = Date.now() + 60001;
  t.mock.method(Date, 'now', () => now);
  await b.sync.tick();
  assert.equal(b.local.get(key).text, value.text);
  assert.deepEqual(fs.readFileSync(b.sync.blobFile(digest)), bytes);
  assert.deepEqual(b.sync.queueErrors(), []);
});

test('a failed cache write is retried even when the next pull has no newer conversation changes', async t => {
  const { a, b } = fixture(t), key = stateKey('pin', machine, 'chat-a');
  a.edit('pin', 'chat-a', true); await a.sync.tick();
  b.sync.load(); b.sync.save();
  const open = fs.promises.open;
  fs.promises.open = (file, ...args) => {
    if (file.startsWith(b.sync.file + '.') && file.endsWith('.tmp')) throw new Error('Conversation cache disk is full');
    return open(file, ...args);
  };
  try { await assert.rejects(b.sync.tick(), /cache disk is full/); }
  finally { fs.promises.open = open; }
  const cursor = b.sync.state.cursor;
  assert.ok(cursor > 0); assert.equal(b.sync.dirty, true);
  assert.equal(JSON.parse(fs.readFileSync(b.sync.file, 'utf8')).cursor, 0);
  await b.sync.tick();
  assert.equal(b.sync.dirty, false);
  b.restart(); b.sync.load();
  assert.equal(b.sync.state.cursor, cursor); assert.equal(b.sync.state.entries[key].value, true);
});

test('later pulls refresh conflicted remote versions before resolving either local or remote', async t => {
  const { a, b } = fixture(t);
  for (const id of ['choose-local', 'choose-remote']) a.edit('draft', id, draft('Initial shared text'));
  await a.sync.tick(); await b.sync.tick();
  for (const id of ['choose-local', 'choose-remote']) { a.edit('draft', id, draft('First remote edit')); b.edit('draft', id, draft('Keep local typing')); }
  await a.sync.tick(); await b.sync.tick();
  const previous = b.sync.conflicts();
  for (const id of ['choose-local', 'choose-remote']) a.edit('draft', id, draft('Newest remote edit'));
  await a.sync.tick(); await b.sync.tick();
  for (const conflict of b.sync.conflicts()) {
    assert.equal(conflict.remote.value.text, 'Newest remote edit'); assert.equal(conflict.local.text, 'Keep local typing');
    const stale = previous.find(entry => entry.key === conflict.key);
    await assert.rejects(b.sync.resolve(conflict.key, 'remote', stale.version), /versions changed/);
  }
  const localKey = stateKey('draft', machine, 'choose-local'), remoteKey = stateKey('draft', machine, 'choose-remote');
  await b.sync.resolve(localKey, 'local', b.sync.conflicts().find(entry => entry.key === localKey).version);
  await b.sync.resolve(remoteKey, 'remote', b.sync.conflicts().find(entry => entry.key === remoteKey).version);
  await b.sync.tick(); await a.sync.tick();
  assert.equal(a.local.get(localKey).text, 'Keep local typing'); assert.equal(b.local.get(remoteKey).text, 'Newest remote edit');
  assert.equal(b.sync.conflicts().length, 0); assert.equal(b.sync.pending(), false);
});

test('typing during attachment upload chains the saved in-flight draft instead of replacing it or self-conflicting', async t => {
  const { a, b } = fixture(t), key = stateKey('draft', machine, 'chat-a');
  const digest = a.sync.keepBlob(Buffer.from('Image awaiting upload'));
  const first = { ...draft('Before upload finishes'), images: [{ hash: digest, mime: 'image/png', name: 'fixture.png' }] };
  const call = a.shared.bridge.call;
  let releaseUpload, uploadStarted;
  const hold = new Promise(resolve => { releaseUpload = resolve; });
  const started = new Promise(resolve => { uploadStarted = resolve; });
  a.shared.bridge.call = async (method, args) => { if (method === 'blob-put') { uploadStarted(); await hold; } return call(method, args); };
  a.edit('draft', 'chat-a', first);
  const sending = a.sync.tick(); await started;
  const original = a.sync.state.pending[0];
  assert.equal(original.sent, true); assert.equal(JSON.parse(fs.readFileSync(a.sync.file, 'utf8')).pending[0].sent, true);
  a.edit('draft', 'chat-a', { ...first, text: 'Typed while image was uploading' });
  assert.equal(a.sync.state.pending.length, 2); assert.equal(a.sync.state.pending[1].parent, original.opId);
  releaseUpload(); await sending;
  assert.equal(a.local.get(key).text, 'Typed while image was uploading'); assert.equal(a.sync.conflicts().length, 0);
  await a.sync.tick(); await b.sync.tick();
  assert.equal(b.local.get(key).text, 'Typed while image was uploading');
  assert.equal(a.sync.pending(), false); assert.equal(a.sync.conflicts().length, 0);
});

test('typing journals only pending edits, survives restart before first upload, and cannot revive an old outbox after a checkpoint', async t => {
  const { a, b } = fixture(t);
  a.edit('draft', 'chat-a', draft('First pending draft'));
  assert.equal(fs.existsSync(a.sync.file), false);
  assert.equal(fs.existsSync(a.sync.file + '.outbox'), true);
  const older = fs.readFileSync(a.sync.file + '.outbox');
  a.restart(); assert.equal(a.sync.pending(), true);
  await a.sync.tick(); await b.sync.tick();
  assert.equal(b.local.get(stateKey('draft', machine, 'chat-a')).text, 'First pending draft');
  assert.equal(fs.existsSync(a.sync.file + '.outbox'), false);
  const checkpoint = fs.readFileSync(a.sync.file);
  a.edit('draft', 'chat-a', draft('Typed after checkpoint'));
  assert.deepEqual(fs.readFileSync(a.sync.file), checkpoint);
  a.restart(); await a.sync.tick(); await b.sync.tick();
  assert.equal(b.local.get(stateKey('draft', machine, 'chat-a')).text, 'Typed after checkpoint');
  fs.writeFileSync(a.sync.file + '.outbox', older);
  a.restart(); assert.equal(a.sync.pending(), false);
});

test('an asynchronous checkpoint retains edits journaled while the snapshot is being written', async t => {
  const { a } = fixture(t);
  a.edit('draft', 'pending', draft('First value'));
  let began, release;
  const started = new Promise(resolve => { began = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (file.startsWith(a.sync.file + '.') && file.endsWith('.tmp')) { began(); await held; }
    return open(file, ...args);
  });
  const saving = a.sync.saveAsync(); await started;
  a.edit('draft', 'pending', draft('Typed during checkpoint'));
  release(); await saving;
  const checkpoint = JSON.parse(fs.readFileSync(a.sync.file, 'utf8'));
  const outbox = JSON.parse(fs.readFileSync(a.sync.file + '.outbox', 'utf8'));
  assert.ok(outbox.sequence > checkpoint.sequence);
  assert.equal(checkpoint.pending[0].value.text, 'First value');
  assert.equal(a.sync.dirty, true);
  a.restart(); a.sync.load();
  assert.equal(a.sync.state.pending[0].value.text, 'Typed during checkpoint');
});

test('a newer synchronous checkpoint supersedes queued asynchronous snapshots without losing the latest outbox', async t => {
  const { a } = fixture(t);
  a.sync.load(); a.sync.state.cursor = 1;
  let began, release;
  const started = new Promise(resolve => { began = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const open = fs.promises.open;
  let opens = 0;
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (file.startsWith(a.sync.file + '.') && file.endsWith('.tmp')) { opens++; began(); await held; }
    return open(file, ...args);
  });
  const first = a.sync.saveAsync(); await started;
  a.sync.state.cursor = 2; const second = a.sync.saveAsync();
  a.sync.state.cursor = 3; a.sync.save();
  a.edit('draft', 'newer-edit', draft('Keep the new outbox'));
  release(); await Promise.all([first, second]);
  assert.equal(opens, 1);
  assert.equal(JSON.parse(fs.readFileSync(a.sync.file, 'utf8')).cursor, 3);
  a.restart(); a.sync.load();
  assert.equal(a.sync.state.cursor, 3);
  assert.equal(a.sync.state.pending[0].value.text, 'Keep the new outbox');
});

test('closing or changing the destination while a checkpoint is in flight flushes the latest snapshot', async t => {
  for (const action of ['close', 'destination']) await t.test(action, async t => {
    const { a } = fixture(t);
    a.sync.load(); a.sync.state.cursor = 1;
    const initial = a.sync.file, namespace = a.shared.key;
    let began, release;
    const started = new Promise(resolve => { began = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (file, ...args) => {
      if (file.startsWith(initial + '.') && file.endsWith('.tmp')) { began(); await held; }
      return open(file, ...args);
    });
    const saving = a.sync.saveAsync(); await started;
    a.sync.state.cursor = 2;
    if (action === 'close') a.restart();
    else { a.shared.key += '-other'; a.sync.load(); a.sync.state.cursor = 3; await a.sync.saveAsync(); }
    release(); await saving;
    if (action === 'destination') {
      assert.equal(JSON.parse(fs.readFileSync(a.sync.file, 'utf8')).cursor, 3);
      a.shared.key = namespace;
    }
    a.sync.load();
    assert.equal(a.sync.state.cursor, 2);
  });
});

test('completion can be acknowledged only after observing the completed turn, even with the latest state revision', async t => {
  const { a, b } = fixture(t), key = stateKey('completion', machine, 'chat-a');
  a.edit('completion', 'chat-a', { status: 'completed', turnId: 'new-turn' });
  await a.sync.tick(); await b.sync.tick();
  b.edit('completion', 'chat-a', null); await b.sync.tick();
  assert.deepEqual(b.local.get(key), { status: 'completed', turnId: 'new-turn' });
  b.sync.capture('completion', machine, 'chat-a', null, false, 'old-turn'); await b.sync.tick();
  assert.deepEqual(b.local.get(key), { status: 'completed', turnId: 'new-turn' });
  b.sync.capture('completion', machine, 'chat-a', null, false, 'new-turn'); await b.sync.tick(); await a.sync.tick();
  assert.equal(a.local.get(key), null);
});

test('failed remote conflict application preserves both drafts and the explicit choice across restart', async t => {
  const { a, b } = fixture(t), key = stateKey('draft', machine, 'chat-a');
  a.edit('draft', 'chat-a', draft('Original')); await a.sync.tick(); await b.sync.tick();
  a.edit('draft', 'chat-a', draft('Remote edit')); b.edit('draft', 'chat-a', draft('My edit'));
  await a.sync.tick(); await b.sync.tick();
  b.sync.apply = async () => { throw new Error('Local draft disk is full'); };
  await assert.rejects(b.sync.resolve(key, 'remote'), /disk is full/);
  assert.equal(b.sync.conflicts()[0].local.text, 'My edit');
  b.restart(); assert.equal(b.sync.conflicts()[0].remote.value.text, 'Remote edit');
  await b.sync.resolve(key, 'remote'); assert.equal(b.local.get(key).text, 'Remote edit');
});


test('interrupted completion markers synchronize and clear only after their interrupted turn is observed', async t => {
  const { a, b } = fixture(t), key = stateKey('completion', machine, 'interrupted-chat');
  const marker = { status: 'failed', reason: 'interrupted', turnId: 'interrupted-turn' };
  assert.throws(() => a.database.request('state-push', { operations: [{ kind: 'completion', machine, id: 'invalid-interrupted', opId: 'invalid-interrupted', base: 0, value: 'interrupted' }] }, 'computer-a'), /Invalid synced completion/);
  a.edit('completion', 'interrupted-chat', marker); await a.sync.tick(); await b.sync.tick();
  assert.deepEqual(b.local.get(key), marker);
  b.sync.capture('completion', machine, 'interrupted-chat', null, false, 'older-turn'); await b.sync.tick();
  assert.deepEqual(b.local.get(key), marker);
  b.sync.capture('completion', machine, 'interrupted-chat', null, false, 'interrupted-turn'); await b.sync.tick(); await a.sync.tick();
  assert.equal(a.local.get(key), null); assert.equal(b.local.get(key), null);
});

test('concurrent note edits and clears preserve both versions until an explicit conflict choice', async t => {
  const { a, b } = fixture(t), key = stateKey('note', machine, 'shared-note');
  a.edit('note', 'shared-note', 'Initial note'); await a.sync.tick(); await b.sync.tick();
  a.edit('note', 'shared-note', 'Remote edit'); b.edit('note', 'shared-note', null);
  await a.sync.tick(); await b.sync.tick();
  assert.equal(b.sync.conflicts().length, 1); assert.equal(b.sync.conflicts()[0].local, null); assert.equal(b.sync.conflicts()[0].remote.value, 'Remote edit');
  await b.sync.resolve(key, 'remote'); assert.equal(b.local.get(key), 'Remote edit');
  b.sync.capture('note', machine, 'shared-note', 'Typed while a newer note arrived', false, undefined, true); await b.sync.tick();
  assert.equal(b.sync.conflicts().length, 1);
  await b.sync.resolve(key, 'local'); await b.sync.tick(); await a.sync.tick(); assert.equal(a.local.get(key), 'Typed while a newer note arrived');
});

test('legacy numeric child revisions normalize before replay and coalesced typing survives a lost ACK plus restart', async t => {
  const { a, b } = fixture(t), key = stateKey('draft', machine, 'legacy-chain'), call = a.shared.bridge.call;
  a.edit('draft', 'legacy-chain', draft('Committed root'));
  a.shared.bridge.call = async (method, args) => { const result = await call(method, args); if (method === 'state-push') throw new Error('Lost ACK'); return result; };
  await assert.rejects(a.sync.tick(), /Lost ACK/);
  const root = a.sync.state.pending[0];
  a.edit('draft', 'legacy-chain', draft('First child')); a.edit('draft', 'legacy-chain', draft('Newest coalesced child'));
  const child = a.sync.state.pending[1]; assert.equal(child.parent, root.opId);
  child.base = root.base; a.sync.savePending(); a.restart(); a.shared.bridge.call = call;
  a.sync.load(); assert.equal(a.sync.state.pending[1].base, null); assert.deepEqual(a.sync.queueErrors(), []);
  const before = a.calls.length; await a.sync.tick();
  const pushed = a.calls.slice(before).filter(call => call.method === 'state-push').flatMap(call => call.args.operations);
  assert.deepEqual(pushed.map(op => op.opId), [root.opId]);
  assert.equal(a.sync.state.pending[0].parent, undefined); assert.ok(a.sync.state.pending[0].base > root.base);
  a.restart(); await a.sync.tick(); await b.sync.tick();
  assert.equal(b.local.get(key).text, 'Newest coalesced child'); assert.equal(a.sync.pending(), false); assert.deepEqual(a.sync.conflicts(), []);
});

test('orphaned, cross-key and cyclic saved edits stay retained and cannot block healthy sync or pulls', async t => {
  const { a, b } = fixture(t);
  a.edit('draft', 'orphan', draft('Preserve orphan')); a.edit('draft', 'cycle', draft('Preserve cycle'));
  const orphan = a.sync.state.pending[0], cycle = a.sync.state.pending[1];
  orphan.parent = 'missing-parent'; orphan.base = 0;
  const other = { ...structuredClone(cycle), opId: 'cycle-child', parent: cycle.opId, base: 0 };
  cycle.parent = other.opId; a.sync.state.pending.push(other);
  a.edit('draft', 'cross-key', draft('Preserve cross-key'));
  a.sync.state.pending.at(-1).parent = orphan.opId;
  a.edit('draft', 'bad-attachments', { text: 'Preserve malformed attachment metadata', images: {} });
  a.edit('pin', 'healthy', true); a.sync.savePending(); a.restart();
  b.edit('note', 'remote-note', 'Keep receiving remote updates'); await b.sync.tick(); await a.sync.tick();
  assert.equal(a.local.get(stateKey('note', machine, 'remote-note')), 'Keep receiving remote updates');
  await b.sync.tick(); assert.equal(b.local.get(stateKey('pin', machine, 'healthy')), true);
  assert.deepEqual(new Set(a.sync.queueErrors().map(error => error.id)), new Set(['orphan', 'cycle', 'cross-key', 'bad-attachments']));
  assert.equal(a.sync.state.pending.length, 5); assert.equal(a.sync.error, null);
  assert.equal(a.calls.filter(call => call.method === 'state-push').flatMap(call => call.args.operations).some(op => op.kind === 'draft'), false);
  a.restart(); assert.equal(a.sync.queueErrors().length, 5);
});

test('one rejected mutation is persisted per conversation while other mutations and incoming updates continue', async t => {
  const { a, b } = fixture(t);
  a.edit('pin', 'invalid', 'not a boolean'); a.edit('finished', 'healthy', true); a.edit('note', 'healthy-note', 'Valid note');
  b.edit('pin', 'peer', true); await b.sync.tick(); await a.sync.tick(); await b.sync.tick();
  assert.equal(b.local.get(stateKey('finished', machine, 'healthy')), true);
  assert.equal(b.local.get(stateKey('note', machine, 'healthy-note')), 'Valid note');
  assert.equal(a.local.get(stateKey('pin', machine, 'peer')), true);
  assert.equal(a.sync.queueErrors()[0].id, 'invalid'); assert.match(a.sync.queueErrors()[0].message, /Invalid synced marker/);
  assert.equal(a.sync.error, null); a.restart(); assert.equal(a.sync.queueErrors().length, 1);
  a.edit('pin', 'invalid', false); await a.sync.tick(); await b.sync.tick();
  assert.equal(b.local.get(stateKey('pin', machine, 'invalid')), false); assert.deepEqual(a.sync.queueErrors(), []);
});

test('bounded blob uploads deliver metadata and pulls before and between chunks and resume safely next tick', async t => {
  const { a, b } = fixture(t), key = stateKey('draft', machine, 'large-draft');
  const images = Array.from({ length: 6 }, (_, index) => ({ hash: a.sync.keepBlob(Buffer.from('Unique image ' + index)), mime: 'image/png', name: index + '.png' }));
  a.edit('draft', 'large-draft', { ...draft('Attachment batch'), images }); a.edit('pin', 'early', true);
  b.edit('note', 'peer-before-upload', 'Already available'); await b.sync.tick();
  const call = a.shared.bridge.call; let chunks = 0;
  a.shared.bridge.call = async (method, args) => {
    if (method === 'blob-put') {
      chunks++;
      assert.equal(a.local.get(stateKey('note', machine, 'peer-before-upload')), 'Already available');
      if (chunks === 1) a.edit('note', 'during-upload', 'Do not wait for six images');
      if (chunks === 2) assert.equal(b.database.request('state-pull', { cursor: 0 }, 'computer-1').result.entries.find(entry => entry.key === stateKey('note', machine, 'during-upload')).value, 'Do not wait for six images');
    }
    return call(method, args);
  };
  await a.sync.tick();
  assert.equal(chunks, 4); assert.equal(a.sync.state.pending.some(op => op.key === key), true);
  assert.equal(a.calls.find(call => call.method === 'state-push').args.operations[0].id, 'early');
  assert.equal(b.database.request('state-pull', { cursor: 0 }, 'computer-1').result.entries.some(entry => entry.key === key), false);
  a.restart(); await a.sync.tick(); await b.sync.tick();
  assert.equal(chunks, 6); assert.equal(b.local.get(key).text, 'Attachment batch'); assert.equal(a.sync.pending(), false);
});

test('an unavailable local blob does not block metadata and a repaired cache retries the same pending edit', async t => {
  const { a, b } = fixture(t), bytes = Buffer.from('Image can be restored'), id = a.sync.keepBlob(bytes);
  a.edit('draft', 'repair-image', { ...draft('Keep this text'), images: [{ hash: id, mime: 'image/png', name: 'a.png' }] });
  fs.unlinkSync(a.sync.blobFile(id)); a.edit('pin', 'healthy', true);
  await a.sync.tick(); await b.sync.tick();
  assert.equal(b.local.get(stateKey('pin', machine, 'healthy')), true); assert.equal(a.sync.queueErrors()[0].id, 'repair-image');
  const operation = a.sync.state.pending[0].opId; a.sync.keepBlob(bytes); await a.sync.tick(); await b.sync.tick();
  assert.equal(b.local.get(stateKey('draft', machine, 'repair-image')).text, 'Keep this text');
  assert.deepEqual(a.sync.queueErrors(), []);
  assert.equal(a.calls.filter(call => call.method === 'state-push').flatMap(call => call.args.operations).some(op => op.opId === operation), true);
});

test('project merges roll back together, replay once and keep stale writes out of deleted projects', t => {
  const { a } = fixture(t);
  const push = (...operations) => a.database.request('state-push', { operations, isolateErrors: true }, 'computer-0').result;
  const pull = cursor => a.database.request('state-pull', { cursor }, 'computer-0').result.entries;
  const merge = operation('projectMerge', 'old', { target: 'new' });
  const original = { id: 'chat', project: 'old', preview: 'Before' };
  push(operation('project', 'old', { provider: 'codex' }), operation('thread', 'chat', original));
  assert.match(push(merge)[0].error, /available project/);
  push(operation('project', 'new', { provider: 'codex' }));
  a.database.db.exec("CREATE TRIGGER fail_merge BEFORE INSERT ON sync_ops BEGIN SELECT RAISE(ABORT,'Receipt failed'); END");
  assert.match(push(merge)[0].error, /Receipt failed/);
  assert.deepEqual(pull(3), []);
  a.database.db.exec('DROP TRIGGER fail_merge');
  const [saved] = push(merge);
  assert.deepEqual(pull(3).map(entry => [entry.kind, entry.value]), [['thread', { ...original, project: 'new' }], ['project', null]]);
  assert.equal(push(merge)[0].revision, saved.revision);
  assert.deepEqual(pull(saved.revision), []);
  const [late] = push(operation('thread', 'chat', { ...original, preview: 'After' }, 'later'));
  assert.deepEqual(late.current.value, { ...original, preview: 'After', project: 'new' });
});

test('an older helper replacing a thread row cannot erase a manual title', t => {
  const { a, b } = fixture(t);
  const chat = { id: 'chat', name: 'Provider', updatedAt: 1 };
  const push = op => a.database.request('state-push', { operations: [op] }, 'computer-0').result[0].current;
  push(operation('thread', chat.id, chat));
  const renamed = push(operation('threadName', chat.id, { name: 'Manual' }));
  const replace = b.database.db.prepare('UPDATE sync_entries SET value=?, revision=revision+1 WHERE key=?');
  const raw = () => b.database.db.prepare('SELECT value FROM sync_entries WHERE key=?').get(renamed.key).value;
  assert.equal(raw(), JSON.stringify({ ...chat, name: 'Manual' }));
  replace.run(JSON.stringify(chat), renamed.key);
  assert.equal(a.database.state.get(renamed.key).value.name, 'Manual');
  const reply = { ...chat, updatedAt: 2, preview: 'Reply' };
  replace.run(JSON.stringify(reply), renamed.key);
  const saved = a.database.state.get(renamed.key);
  assert.equal(saved.manualName, true);
  assert.deepEqual(saved.value, { ...reply, name: 'Manual' });
  assert.equal(raw(), JSON.stringify(reply));
  const edited = { ...reply, name: 'Renamed on the old client' };
  replace.run(JSON.stringify(edited), renamed.key);
  assert.deepEqual(a.database.state.get(renamed.key).value, edited);
  assert.equal(a.database.state.get(renamed.key).manualName, true);
  replace.run('null', renamed.key);
  assert.equal(a.database.state.get(renamed.key).value, null);
});

test('legacy refreshes cannot undo two renames and a previous manual name can be restored', t => {
  const { a, b } = fixture(t);
  const chat = { id: 'chat', name: 'Provider', preview: 'Reply', updatedAt: 1 };
  const push = op => a.database.request('state-push', { operations: [op] }, 'computer-0').result[0].current;
  const { key } = push(operation('thread', chat.id, chat));
  const replace = b.database.db.prepare('UPDATE sync_entries SET value=?, revision=revision+1 WHERE key=?');
  const legacy = name => {
    replace.run(JSON.stringify({ ...chat, name }), key);
    return a.database.state.get(key).value.name;
  };
  push(operation('threadName', chat.id, { name: 'First' }));
  push(operation('threadName', chat.id, { name: 'Second' }, 'second'));
  assert.equal(legacy(chat.name), 'Second');
  assert.equal(legacy('First'), 'First');
  assert.equal(legacy('Second'), 'Second');
  assert.equal(legacy('First'), 'First');
  assert.equal(legacy(chat.name), 'First');
});

test('legacy restores of automatic titles work until a manual rename protects both provider names', t => {
  const { a, b } = fixture(t);
  const chat = { id: 'chat', name: 'Original', preview: 'Reply', updatedAt: 1 };
  const push = op => a.database.request('state-push', { operations: [op] }, 'computer-0').result[0].current;
  const { key } = push(operation('thread', chat.id, chat));
  const legacy = b.database.db.prepare('UPDATE sync_entries SET value=?, revision=revision+1 WHERE key=?');
  const generate = opId => push({ ...operation('thread', chat.id, { ...chat, name: 'Generated' }, opId), observedThreadRevision: a.database.state.get(key).revision });
  generate('generate');
  legacy.run(JSON.stringify(chat), key);
  assert.deepEqual(a.database.state.get(key).value, chat);
  generate('regenerate');
  push(operation('threadName', chat.id, { name: 'Custom' }));
  for (const name of [chat.name, 'Generated']) {
    legacy.run(JSON.stringify({ ...chat, name }), key);
    assert.equal(a.database.state.get(key).value.name, 'Custom');
  }
  push(operation('threadName', chat.id, { name: chat.name }, 'restore'));
  push(operation('threadName', chat.id, { name: 'Newest' }, 'latest'));
  legacy.run(JSON.stringify(chat), key);
  assert.equal(a.database.state.get(key).value.name, 'Newest');
});

test('upgrading the previous trigger keeps ambiguous titles and publishes the new choices', t => {
  const { a } = fixture(t), { db } = a.database;
  const key = stateKey('thread', machine, 'chat'), chat = { id: 'chat', name: 'Legacy edit', preview: 'Reply' };
  db.prepare('INSERT INTO sync_entries VALUES(?,?,?,?,?,?,?)').run(key, 'thread', machine, chat.id, 12, JSON.stringify(chat), 'old');
  db.prepare('INSERT INTO sync_thread_titles VALUES(?,?,1,?)').run(key, 'Saved', chat.name);
  db.exec('DROP INDEX sync_title_choices');
  const upgraded = new StateDatabase(db);
  const [entry] = upgraded.request('state-pull', { cursor: 12 }, 'new').entries;
  assert.deepEqual(entry.titleChoices, [chat.name]);
  assert.equal(new StateDatabase(db).get(key).revision, entry.revision);
  db.prepare("UPDATE sync_entries SET value=json_set(value,'$.name','Original'),revision=revision+1 WHERE key=?").run(key);
  assert.equal(upgraded.get(key).value.name, 'Saved');
  assert.deepEqual(upgraded.get(key).titleChoices, ['Original', chat.name]);
});

test('upgrade protects a manual rename even if only one of two provider titles survived', t => {
  const { a } = fixture(t), { db } = a.database;
  const key = stateKey('thread', machine, 'restored');
  const chat = { id: 'restored', name: 'Custom', preview: 'Same reply' };
  db.prepare('INSERT INTO sync_entries VALUES(?,?,?,?,?,?,?)').run(key, 'thread', machine, chat.id, 4, JSON.stringify(chat), 'old');
  db.prepare('INSERT INTO sync_thread_titles VALUES(?,?,1,?)').run(key, chat.name, 'Generated');
  db.prepare("INSERT INTO sync_title_sources VALUES(?,?,'provider')").run(key, 'Generated');
  db.exec('DROP TRIGGER sync_title_cleanup');
  const upgraded = new StateDatabase(db);
  assert.equal(upgraded.get(key).revision, 4);
  db.prepare("UPDATE sync_entries SET value=json_set(value,'$.name','Original'),revision=5 WHERE key=?").run(key);
  assert.equal(upgraded.get(key).value.name, chat.name);
  assert.deepEqual(upgraded.get(key).titleChoices, ['Original']);
  assert.equal(new StateDatabase(db).get(key).revision, 5);
});

test('resolving titles retires only the alternatives actually displayed', t => {
  const { a } = fixture(t), { db, state } = a.database;
  const key = stateKey('thread', machine, 'titles');
  const push = op => a.database.request('state-push', { operations: [op] }, 'new').result[0];
  push(operation('thread', 'titles', { id: 'titles', name: 'Saved' }));
  db.prepare('INSERT INTO sync_thread_titles VALUES(?,?,1,NULL)').run(key, 'Saved');
  const replace = db.prepare("UPDATE sync_entries SET value=json_set(value,'$.name',?),revision=revision+1 WHERE key=?");
  for (let n = 1; n <= 9; n++) replace.run('Option ' + n, key);
  const shown = state.get(key);
  assert.equal(shown.titleChoices.length, 8);
  assert.equal(push(operation('titleChoice', 'titles', { name: 'Option 1' }, 'hidden', shown.revision)).conflict, true);
  const first = push(operation('titleChoice', 'titles', { name: 'Option 9' }, 'choose', shown.revision));
  assert.deepEqual(first.current.titleChoices, ['Option 1']);
  const second = push(operation('titleChoice', 'titles', { name: 'Option 9' }, 'keep', first.revision));
  assert.equal(second.current.titleChoices, undefined);
});

test('a lost acknowledgement for an unchanged legacy preview cannot roll back a newer reply', t => {
  const { a } = fixture(t);
  const chat = { id: 'chat', name: 'Original', preview: 'First', updatedAt: 1 };
  const push = op => a.database.request('state-push', { operations: [op] }, 'computer-0').result[0];
  push(operation('thread', chat.id, chat));
  push(operation('threadName', chat.id, { name: 'Custom' }));
  const stale = push(operation('thread', chat.id, chat, 'stale'));
  const repeat = operation('thread', chat.id, chat, 'repeat');
  assert.equal(push(repeat).revision, stale.revision);
  const latest = push({ ...operation('thread', chat.id, { ...chat, preview: 'Latest', updatedAt: 2 }, 'latest'), observedThreadRevision: stale.revision });
  const retry = push(repeat);
  assert.equal(retry.revision, stale.revision);
  assert.deepEqual(retry.current, latest.current);
});

test('a full database can install workflow triggers and restores the page limit', t => {
  const db = new (require('node:sqlite').DatabaseSync)(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA page_size=1024');
  new StateDatabase(db);
  db.exec('DROP TRIGGER guard_inherited_workflow_limit; DROP TRIGGER mark_workflow_limits; VACUUM');
  const pages = () => db.prepare('PRAGMA page_count').get().page_count;
  const before = pages();
  db.exec(`PRAGMA max_page_count=${before}`);
  new StateDatabase(db);
  assert.ok(pages() > before);
  assert.equal(db.prepare('PRAGMA max_page_count').get().max_page_count, pages());
});

test('a full database migrates a large manual title catalog and restores the page limit', t => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA page_size=4096');
  new StateDatabase(db);
  db.exec('DROP TRIGGER sync_legacy_rename; DROP TRIGGER sync_title_cleanup; DROP TABLE sync_thread_titles; DROP TABLE sync_title_sources');
  const insert = db.prepare('INSERT INTO sync_entries VALUES(?,?,?,?,?,?,?)');
  for (let i = 1; i <= 500; i++) {
    const id = 'legacy-' + i, name = 'Saved ' + i + ' ' + 'x'.repeat(160);
    insert.run(stateKey('thread', machine, id), 'thread', machine, id, i, JSON.stringify({ id, name, manualName: true }), 'old');
  }
  const pages = () => db.prepare('PRAGMA page_count').get().page_count;
  const limit = () => db.prepare('PRAGMA max_page_count').get().max_page_count;
  const original = pages();
  db.exec(`PRAGMA max_page_count=${original}`);
  const migrated = new StateDatabase(db);
  assert.ok(pages() > original + 16);
  assert.equal(limit(), pages());
  assert.equal(db.prepare('SELECT count(*) AS n FROM sync_thread_titles WHERE manual=1').get().n, 500);
  const key = stateKey('thread', machine, 'legacy-500');
  assert.equal(migrated.get(key).value.name, 'Saved 500 ' + 'x'.repeat(160));
  assert.deepEqual(new StateDatabase(db).get(key), migrated.get(key));
});

test('title migration keeps manual names outside the legacy preview without bumping revisions', t => {
  const { a } = fixture(t), { db } = a.database;
  const chat = { id: 'chat', name: 'Saved', preview: 'Reply' };
  const key = stateKey('thread', machine, chat.id);
  db.prepare('INSERT INTO sync_entries VALUES(?,?,?,?,?,?,?)').run(key, 'thread', machine, chat.id, 1, JSON.stringify({ ...chat, manualName: true }), 'older');
  db.exec('CREATE TRIGGER IF NOT EXISTS preserve_thread_name AFTER UPDATE OF value ON sync_entries BEGIN SELECT 1; END');
  db.exec("CREATE TRIGGER fail_migration BEFORE UPDATE ON sync_entries BEGIN SELECT RAISE(ABORT,'Migration failed'); END");
  const limit = db.prepare('PRAGMA max_page_count').get().max_page_count;
  assert.throws(() => new StateDatabase(db), /Migration failed/);
  assert.equal(db.prepare('PRAGMA max_page_count').get().max_page_count, limit);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='preserve_thread_name'").get());
  assert.equal(db.prepare('SELECT 1 FROM sync_thread_titles WHERE key=?').get(key), undefined);
  db.exec('DROP TRIGGER fail_migration');
  const migrated = new StateDatabase(db);
  assert.equal(migrated.get(key).manualName, true);
  assert.equal(db.prepare('SELECT value FROM sync_entries WHERE key=?').get(key).value, JSON.stringify(chat));
  assert.equal(new StateDatabase(db).get(key).revision, 1);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='preserve_thread_name'").get(), undefined);
  const replace = db.prepare('UPDATE sync_entries SET value=?, revision=revision+1 WHERE key=?');
  replace.run(JSON.stringify({ ...chat, name: 'Deliberate edit' }), key);
  assert.equal(migrated.get(key).value.name, chat.name);
  replace.run(JSON.stringify({ ...chat, name: 'Provider' }), key);
  assert.equal(migrated.get(key).value.name, chat.name);
  assert.deepEqual(new StateDatabase(db).get(key).titleChoices.sort(), ['Deliberate edit', 'Provider']);
  migrated.request('state-push', { operations: [operation('titleChoice', chat.id, { name: 'Deliberate edit' }, 'choose', migrated.get(key).revision)] }, 'computer-0');
  assert.equal(migrated.get(key).titleChoices, undefined);
  replace.run(JSON.stringify({ ...chat, name: 'Provider' }), key);
  assert.equal(migrated.get(key).value.name, 'Deliberate edit');
  assert.equal(migrated.get(key).titleChoices, undefined);
  replace.run(JSON.stringify({ ...chat, name: 'Previously unseen provider title' }), key);
  assert.equal(migrated.get(key).value.name, 'Deliberate edit');
  assert.deepEqual(migrated.get(key).titleChoices, ['Previously unseen provider title']);
});

test('upgrading the first title table drops guessed rejections and protects renamed chats', t => {
  const { a } = fixture(t), { db } = a.database;
  const push = op => a.database.request('state-push', { operations: [op] }, 'computer-0').result[0].current;
  const chat = { id: 'chat', name: 'Second', preview: 'Reply' };
  const manual = push(operation('thread', chat.id, chat));
  const auto = push(operation('thread', 'auto', { id: 'auto', name: 'Placeholder' }));
  db.exec('DROP TRIGGER sync_legacy_rename');
  const seed = db.prepare('INSERT INTO sync_thread_titles VALUES(?,?,?,?)');
  seed.run(manual.key, chat.name, 1, 'First');
  seed.run(auto.key, 'Placeholder', 0, 'Generated');
  const upgraded = new StateDatabase(db);
  assert.equal(upgraded.get(auto.key).previousName, undefined);
  let sequence = 0;
  const refresh = name => push(operation('thread', chat.id, { ...chat, name }, 'legacy-' + ++sequence));
  assert.equal(refresh('Provider').value.name, chat.name);
  const ambiguous = refresh('First');
  assert.equal(ambiguous.value.name, chat.name);
  assert.deepEqual(ambiguous.titleChoices.sort(), ['First', 'Provider']);
  assert.equal(push(operation('threadName', chat.id, { name: 'First' })).value.name, 'First');
  const stale = refresh('Provider');
  assert.equal(stale.value.name, 'First');
  assert.equal(refresh('Provider').revision, stale.revision);
});

test('a client unaware of manual titles can update previews without undoing a rename', t => {
  const { a } = fixture(t);
  const push = op => a.database.request('state-push', { operations: [op] }, 'computer-0').result[0].current;
  const chat = { id: 'chat', name: 'Provider', updatedAt: 1 };
  push(operation('thread', chat.id, chat));
  const renamed = push(operation('threadName', chat.id, { name: 'Manual' }));
  const reply = { ...chat, updatedAt: 2, preview: 'Reply' };
  const saved = push({ ...operation('thread', chat.id, reply, 'reply'), observedThreadRevision: renamed.revision });
  assert.deepEqual(saved.value, { ...reply, name: 'Manual' });
  assert.equal(push(operation('threadName', chat.id, { name: 'Revised' }, 'rename')).value.name, 'Revised');
  assert.equal(push(operation('thread', chat.id, null, 'archive')).value, null);
});

test('a move keeps a same-second preview only when based on the current revision', t => {
  const { a } = fixture(t);
  const push = op => a.database.request('state-push', { operations: [op] }, 'computer-0').result[0];
  const chat = { id: 'chat', project: 'first', name: 'Chat', updatedAt: 2, preview: 'First' };
  const { revision } = push(operation('thread', chat.id, chat));
  const move = (project, preview) => push({ ...operation('thread', chat.id, { ...chat, project, preview }, project), moveProject: true, observedThreadRevision: revision });
  assert.equal(move('second', 'Final').current.value.preview, 'Final');
  assert.equal(move('third', 'Stale').current.value.preview, 'Final');
});

test('explicit moves follow merged destinations, keep newer remote messages and respect archives', t => {
  const { a } = fixture(t);
  const push = (...operations) => a.database.request('state-push', { operations, isolateErrors: true }, 'computer-0').result;
  const project = { provider: 'codex' };
  const remote = { id: 'chat', name: 'Renamed', project: 'other', updatedAt: 2, preview: 'Newer' };
  push(operation('project', 'old', project), operation('project', 'new', project), operation('projectMerge', 'old', { target: 'new' }), operation('thread', 'chat', remote));
  const move = { ...operation('thread', 'chat', { ...remote, name: 'Old', project: 'old', preview: 'Earlier', updatedAt: 1 }, 'move'), moveProject: true, observedThreadRevision: 0 };
  assert.match(push({ ...move, observedThreadRevision: undefined })[0].error, /Invalid conversation project move/);
  assert.deepEqual(push(move)[0].current.value, { ...remote, project: 'new' });
  assert.deepEqual(push({ ...move, opId: 'ungroup', value: { ...move.value, project: null } })[0].current.value, { ...remote, project: null });
  push(operation('thread', 'chat', null, 'archive'));
  assert.equal(push({ ...move, opId: 'late-move' })[0].current.value, null);
});

test('project redirects survive server restart and stay scoped to the original machine', t => {
  const { a } = fixture(t);
  const other = 'access:other';
  const push = (...operations) => a.database.request('state-push', { operations }, 'computer-0').result;
  const project = { provider: 'codex' };
  push(operation('project', 'old', project), operation('project', 'new', project), operation('projectMerge', 'old', { target: 'new' }));
  const reopened = new SharedScheduleDatabase(a.database.file);
  t.after(() => reopened.close());
  const chat = { project: 'old', preview: 'Offline' };
  const [rename, local, unrelated] = reopened.request('state-push', { operations: [
    operation('project', 'old', { ...project, name: 'Stale rename' }, 'rename'),
    operation('thread', 'offline', chat),
    { ...operation('thread', 'offline', chat, 'unrelated'), machine: other }
  ] }, 'computer-1').result;
  assert.equal(rename.current.value, null);
  assert.equal(local.current.value.project, 'new');
  assert.equal(unrelated.current.value.project, 'old');
});

test('an operation and its receipt roll back together when receipt storage fails', t => {
  const { a } = fixture(t), prepare = a.database.db.prepare.bind(a.database.db), op = operation('note', 'atomic', 'No partial commit', 'atomic-operation');
  t.mock.method(a.database.db, 'prepare', sql => {
    if (sql.startsWith('INSERT INTO sync_ops')) throw new Error('Receipt storage full');
    return prepare(sql);
  });
  const [failed] = a.database.request('state-push', { operations: [op], isolateErrors: true }, 'computer-0').result;
  assert.match(failed.error, /Receipt storage full/);
  assert.equal(a.database.request('state-pull', { cursor: 0 }, 'computer-0').result.entries.length, 0);
  t.mock.restoreAll();
  const [saved] = a.database.request('state-push', { operations: [op] }, 'computer-0').result;
  assert.equal(saved.revision, 1); assert.equal(saved.current.value, 'No partial commit');
});

test('receipt replay succeeds after an obsolete attachment has been collected without restoring the obsolete draft', t => {
  const { a } = fixture(t), now = Date.now(), bytes = Buffer.from('Old attachment'), digest = hash(bytes);
  a.database.request('blob-put', { hash: digest, data: bytes.toString('base64') }, 'computer-0', now);
  const original = operation('draft', 'collected', { ...draft('Old draft'), images: [{ hash: digest, mime: 'image/png', name: 'old.png' }] }, 'old-image-operation');
  const [first] = a.database.request('state-push', { operations: [original] }, 'computer-0', now).result;
  const [newer] = a.database.request('state-push', { operations: [operation('draft', 'collected', draft('New draft'), 'new-draft-operation', first.revision)] }, 'computer-0', now).result;
  a.database.request('blob-prepare', { hashes: [] }, 'computer-0', now + blobGraceMs + 60001);
  assert.throws(() => a.database.request('blob-get', { hash: digest }, 'computer-0'), /not found/);
  const [receipt] = a.database.request('state-push', { operations: [original] }, 'computer-0').result;
  assert.equal(receipt.revision, first.revision); assert.equal(receipt.current.revision, newer.revision); assert.equal(receipt.current.value.text, 'New draft');
});

test('sending a journaled edit persists its sent marker without rewriting the whole snapshot', async t => {
  const { a } = fixture(t), call = a.shared.bridge.call;
  a.sync.load();
  a.sync.save();
  const snapshot = fs.readFileSync(a.sync.file);
  a.edit('note', 'journaled-send', 'First note');
  const id = a.sync.state.pending[0].opId;
  a.shared.bridge.call = async (method, args) => {
    if (method === 'state-push') {
      assert.deepEqual(fs.readFileSync(a.sync.file), snapshot);
      const outbox = JSON.parse(fs.readFileSync(a.sync.file + '.outbox', 'utf8'));
      assert.equal(outbox.pending.find(op => op.opId === id).sent, true);
      await call(method, args);
      throw new Error('Lost acknowledgement');
    }
    return call(method, args);
  };
  await assert.rejects(a.sync.tick(), /Lost acknowledgement/);
  a.shared.bridge.call = call;
  a.restart(); a.sync.load();
  assert.equal(a.sync.state.pending[0].opId, id);
  assert.equal(a.sync.state.pending[0].sent, true);
  await a.sync.tick();
  assert.equal(a.sync.pending(), false);
  assert.equal(a.sync.state.entries[stateKey('note', machine, 'journaled-send')].value, 'First note');
});

test('an acknowledged parent and typing journal recover together after its checkpoint write fails and the client restarts', async t => {
  const { a, b } = fixture(t), key = stateKey('draft', machine, 'checkpoint-crash'), call = a.shared.bridge.call;
  const open = fs.promises.open; let failCheckpoint = false;
  t.mock.method(fs.promises, 'open', (file, ...args) => {
    if (failCheckpoint && file.startsWith(a.sync.file + '.') && file.endsWith('.tmp')) throw new Error('Checkpoint unavailable after ACK');
    return open(file, ...args);
  });
  a.shared.bridge.call = async (method, args) => {
    const result = await call(method, args);
    if (method === 'state-push') {
      a.edit('draft', 'checkpoint-crash', draft('Typed while parent was in flight'));
      a.edit('draft', 'checkpoint-crash', draft('Newest typing before crash'));
      failCheckpoint = true;
    }
    return result;
  };
  a.edit('draft', 'checkpoint-crash', draft('Acknowledged parent'));
  await assert.rejects(a.sync.tick(), /Checkpoint unavailable/);
  failCheckpoint = false; a.shared.bridge.call = call; a.restart(); a.sync.load();
  assert.equal(a.sync.state.pending.length, 2); assert.equal(a.sync.state.pending[1].base, null);
  await a.sync.tick(); await a.sync.tick(); await b.sync.tick();
  assert.equal(b.local.get(key).text, 'Newest typing before crash'); assert.equal(a.sync.pending(), false); assert.deepEqual(a.sync.conflicts(), []);
});

test('editing a later attachment draft before its upload starts never dispatches its replaced snapshot', async t => {
  const { a, b } = fixture(t), id = a.sync.keepBlob(Buffer.from('Shared test image'));
  const withImage = text => ({ ...draft(text), images: [{ hash: id, mime: 'image/png', name: 'a.png' }] });
  a.edit('draft', 'first-upload', withImage('First draft'));
  a.edit('draft', 'later-upload', withImage('Superseded draft'));
  const replaced = a.sync.state.pending[1].opId, call = a.shared.bridge.call; let edited = false;
  a.shared.bridge.call = async (method, args) => {
    if (method === 'blob-put' && !edited) { edited = true; a.edit('draft', 'later-upload', withImage('Newest draft')); }
    return call(method, args);
  };
  await a.sync.tick(); await a.sync.tick(); await b.sync.tick();
  assert.equal(b.local.get(stateKey('draft', machine, 'later-upload')).text, 'Newest draft');
  assert.equal(a.calls.filter(call => call.method === 'state-push').flatMap(call => call.args.operations).some(op => op.opId === replaced), false);
  assert.deepEqual(a.sync.conflicts(), []); assert.equal(a.sync.pending(), false);
});

test('remote resolution callbacks restore pending versions on failure and run only for the chosen remote version', async t => {
  const { a, b } = fixture(t), key = stateKey('note', machine, 'callback-note');
  a.edit('note', 'callback-note', 'Original'); await a.sync.tick(); await b.sync.tick();
  a.edit('note', 'callback-note', 'Remote version'); b.edit('note', 'callback-note', 'Preserved local version');
  await a.sync.tick(); await b.sync.tick();
  const conflict = b.sync.conflicts()[0], pending = structuredClone(b.sync.state.pending);
  let callbacks = 0;
  await assert.rejects(b.sync.resolve(key, 'remote', conflict.version, async () => {
    callbacks++; assert.equal(b.local.get(key), 'Remote version'); throw new Error('Native history could not load');
  }), /Native history could not load/);
  assert.equal(callbacks, 1); assert.deepEqual(b.sync.state.pending, pending);
  assert.equal(b.sync.conflicts()[0].local, 'Preserved local version'); assert.equal(b.sync.conflicts()[0].remote.value, 'Remote version');
  b.restart();
  await b.sync.resolve(key, 'remote', conflict.version, async () => { callbacks++; });
  assert.equal(callbacks, 2); assert.equal(b.sync.pending(), false); assert.deepEqual(b.sync.conflicts(), []);
  await assert.rejects(b.sync.resolve(key, 'remote', conflict.version, async () => { callbacks++; }), /no longer available/);
  assert.equal(callbacks, 2);
  a.edit('note', 'callback-note', 'Another remote edit'); b.edit('note', 'callback-note', 'Choose local');
  await a.sync.tick(); await b.sync.tick();
  await b.sync.resolve(key, 'local', undefined, async () => { throw new Error('Local choices must not call afterRemote'); });
  await b.sync.tick(); await a.sync.tick(); assert.equal(a.local.get(key), 'Choose local');
});

test('state-get remains available while a blob transfer is held by another sync operation', async t => {
  const { a, b } = fixture(t);
  b.edit('note', 'control-read', 'Read without waiting for upload'); await b.sync.tick();
  const id = a.sync.keepBlob(Buffer.from('Held transfer'));
  a.edit('draft', 'held-transfer', { ...draft('Upload pending'), images: [{ hash: id, mime: 'image/png', name: 'a.png' }] });
  const call = a.shared.bridge.call; let release, started;
  const held = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
  a.shared.bridge.call = async (method, args) => { if (method === 'blob-put') { started(); await held; } return call(method, args); };
  const uploading = a.sync.tick(); await began;
  try {
    const entry = await a.shared.bridge.call('state-get', { kind: 'note', machine, id: 'control-read' });
    assert.equal(entry.value, 'Read without waiting for upload');
    assert.equal(a.sync.state.pending.some(op => op.id === 'held-transfer'), true);
  } finally { release(); await uploading; }
});

test('remote resolution rollback restores its original journal without touching a replacement namespace', async t => {
  for (const outcome of ['reject', 'return']) await t.test(outcome, async t => {
    const { a, b } = fixture(t), key = stateKey('note', machine, 'old-conflict');
    a.edit('note', 'old-conflict', 'Original'); await a.sync.tick(); await b.sync.tick();
    a.edit('note', 'old-conflict', 'Remote version'); b.edit('note', 'old-conflict', 'Keep local version');
    await a.sync.tick(); await b.sync.tick();
    const oldNamespace = b.shared.key, oldFile = b.sync.file, pending = structuredClone(b.sync.state.pending), conflict = b.sync.conflicts()[0];
    let release, started;
    const held = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
    const resolving = b.sync.resolve(key, 'remote', conflict.version, async () => {
      started(); await held; if (outcome === 'reject') throw new Error('Native import failed after switching destination');
    });
    await began;
    assert.equal(JSON.parse(fs.readFileSync(oldFile, 'utf8')).pending.length, 0);
    b.shared.key = 'fixture-server:/replacement'; b.sync.load();
    b.edit('note', 'new-namespace', 'Keep new namespace data'); b.sync.save();
    const replacement = b.sync.state, newFile = b.sync.file, newBytes = fs.readFileSync(newFile);
    release(); await assert.rejects(resolving, /Native import failed|destination changed/);
    assert.equal(b.sync.state, replacement); assert.equal(b.sync.file, newFile);
    assert.deepEqual(fs.readFileSync(newFile), newBytes);
    assert.equal(replacement.conflicts[key], undefined); assert.equal(replacement.entries[key], undefined);
    const recovered = JSON.parse(fs.readFileSync(oldFile, 'utf8'));
    assert.deepEqual(recovered.pending, pending); assert.equal(recovered.conflicts[key].remote.value, 'Remote version');
    b.shared.key = oldNamespace; b.restart();
    assert.equal(b.sync.conflicts()[0].local, 'Keep local version');
    b.shared.key = 'fixture-server:/replacement'; b.restart(); b.sync.load();
    assert.equal(b.sync.state.pending[0].value, 'Keep new namespace data'); assert.equal(b.sync.state.conflicts[key], undefined);
  });
});

test('a delayed conflict checkpoint cannot overwrite edits made after switching away and back', async t => {
  const { a, b } = fixture(t), key = stateKey('note', machine, 'old-conflict');
  a.edit('note', 'old-conflict', 'Original'); await a.sync.tick(); await b.sync.tick();
  a.edit('note', 'old-conflict', 'Remote version'); b.edit('note', 'old-conflict', 'Keep local version');
  await a.sync.tick(); await b.sync.tick();
  const originalNamespace = b.shared.key, originalFile = b.sync.file;
  let release, started;
  const held = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (file.startsWith(originalFile + '.') && file.endsWith('.tmp')) { started(); await held; }
    return open(file, ...args);
  });
  const resolving = b.sync.resolve(key, 'remote');
  await began;
  b.shared.key = 'fixture-server:/replacement'; b.sync.load();
  b.shared.key = originalNamespace; b.sync.load();
  b.edit('note', 'new-note', 'An unrelated new edit');
  release(); await assert.rejects(resolving, /destination changed/);
  b.restart();
  assert.equal(b.sync.conflicts().find(item => item.key === key).local, 'Keep local version');
  assert.equal(b.sync.state.pending.find(op => op.id === 'new-note').value, 'An unrelated new edit');
});

test('closing during a remote choice preserves the unresolved conflict and concurrent edits', async t => {
  for (const destination of ['same', 'replacement']) await t.test(destination, async t => {
    const { a, b } = fixture(t), key = stateKey('note', machine, 'old-conflict');
    a.edit('note', 'old-conflict', 'Original'); await a.sync.tick(); await b.sync.tick();
    a.edit('note', 'old-conflict', 'Remote version'); b.edit('note', 'old-conflict', 'Keep local version');
    await a.sync.tick(); await b.sync.tick();
    const originalNamespace = b.shared.key, originalFile = b.sync.file;
    let release, started;
    const held = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (file, ...args) => {
      if (file.startsWith(originalFile + '.') && file.endsWith('.tmp')) { started(); await held; }
      return open(file, ...args);
    });
    const resolving = b.sync.resolve(key, 'remote');
    await began;
    if (destination === 'replacement') { b.shared.key = 'fixture-server:/replacement'; b.sync.load(); }
    else b.edit('note', 'old-conflict', 'Typed during remote choice');
    b.edit('note', 'new-note', 'An unrelated new edit');
    const activeNamespace = b.shared.key;
    b.restart();
    b.shared.key = originalNamespace;
    const conflict = b.sync.conflicts().find(item => item.key === key);
    assert.equal(conflict.local, destination === 'same' ? 'Typed during remote choice' : 'Keep local version');
    if (destination === 'same') {
      assert.equal(b.sync.state.pending.find(op => op.id === 'new-note').value, 'An unrelated new edit');
      assert.deepEqual(b.sync.queueErrors(), []);
    } else {
      const savedReplacement = new ConversationSync({ directory: b.sync.directory, shared: { ...b.shared, key: activeNamespace }, apply: async () => {} });
      savedReplacement.load();
      assert.equal(savedReplacement.state.pending.find(op => op.id === 'new-note').value, 'An unrelated new edit');
      savedReplacement.close();
    }
    const durable = fs.readFileSync(originalFile, 'utf8');
    release(); await assert.rejects(resolving, /closed before resolving/);
    assert.equal(fs.readFileSync(originalFile, 'utf8'), durable);
  });
});

test('blob cleanup preserves unsynced attachments when a remote conflict choice is interrupted', async t => {
  const { a, b } = fixture(t), id = 'unresolved-image', key = stateKey('draft', machine, id);
  a.edit('draft', id, draft('Original')); await a.sync.tick(); await b.sync.tick();
  a.edit('draft', id, draft('Remote version')); b.edit('draft', id, draft('Local version'));
  await a.sync.tick(); await b.sync.tick();
  const localBytes = Buffer.from('Unsynced local attachment'), localHash = b.sync.keepBlob(localBytes);
  const local = { ...draft('Local draft with image'), images: [{ hash: localHash, mime: 'image/png', name: 'local.png' }] };
  b.edit('draft', id, local);
  const old = b.sync, aged = new Date(Date.now() - 2 * blobGraceMs);
  fs.utimesSync(old.blobFile(localHash), aged, aged);
  const orphanHash = old.keepBlob(Buffer.from('Unreferenced old attachment'));
  fs.utimesSync(old.blobFile(orphanHash), aged, aged);
  const remoteHash = a.sync.keepBlob(Buffer.from('Remote attachment'));
  a.edit('draft', id, { ...draft('Remote draft with image'), images: [{ hash: remoteHash, mime: 'image/png', name: 'remote.png' }] });
  await a.sync.tick(); await old.tick();
  assert.equal(fs.existsSync(old.blobFile(remoteHash)), false);
  assert.throws(() => b.database.request('blob-get', { hash: localHash }, 'computer-1'), /not found/);
  assert.deepEqual(old.conflicts()[0].local, local);
  let release, started;
  const held = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
  const call = b.shared.bridge.call;
  b.shared.bridge.call = async (method, args) => {
    if (method === 'blob-get' && args.hash === remoteHash) { started(); await held; }
    return call(method, args);
  };
  const resolving = old.resolve(key, 'remote');
  const cancelled = assert.rejects(resolving, /destination changed/);
  await began;
  try {
    old.nextBlobGc = 0;
    await old.tick();
    assert.equal(fs.existsSync(old.blobFile(orphanHash)), false);
    b.restart();
    assert.deepEqual(b.sync.conflicts()[0].local, local);
    assert.deepEqual(fs.readFileSync(b.sync.blobFile(localHash)), localBytes);
  } finally {
    old.close(); release(); await cancelled;
  }
});

test('closing after a remote choice was applied commits the choice', async t => {
  const { a, b } = fixture(t), key = stateKey('note', machine, 'commit-conflict');
  a.edit('note', 'commit-conflict', 'Original'); await a.sync.tick(); await b.sync.tick();
  a.edit('note', 'commit-conflict', 'Remote version'); b.edit('note', 'commit-conflict', 'Local version');
  await a.sync.tick(); await b.sync.tick();
  const file = b.sync.file;
  let release, started, checkpoints = 0;
  const held = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (name, ...args) => {
    if (name.startsWith(file + '.') && name.endsWith('.tmp') && ++checkpoints === 2) { started(); await held; }
    return open(name, ...args);
  });
  const resolving = b.sync.resolve(key, 'remote'); await began;
  assert.equal(b.local.get(key), 'Remote version');
  b.restart();
  assert.deepEqual(b.sync.conflicts(), []); assert.equal(b.sync.pending(), false);
  const durable = fs.readFileSync(file, 'utf8');
  release(); await assert.rejects(resolving, /destination changed/);
  assert.equal(fs.readFileSync(file, 'utf8'), durable);
});

test('closing restores unresolved choices in both the old and current destination', async t => {
  const { b } = fixture(t), firstNamespace = b.shared.key;
  b.sync.load();
  const beginResolution = id => {
    const key = stateKey('note', machine, id);
    b.edit('note', id, 'Local ' + id);
    b.sync.state.conflicts[key] = { remote: { key, kind: 'note', machine, id, revision: 1, value: 'Remote ' + id } };
    b.sync.save();
    let release, started;
    const held = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
    const operation = b.sync.resolve(key, 'remote', undefined, async () => { started(); await held; });
    return { key, began, release, operation, file: b.sync.file };
  };
  const first = beginResolution('first-conflict'); await first.began;
  b.shared.key = 'fixture-server:/replacement'; b.sync.load();
  const second = beginResolution('second-conflict'); await second.began;
  b.restart();
  assert.equal(b.sync.conflicts()[0].local, 'Local second-conflict');
  const original = new ConversationSync({ directory: b.sync.directory, shared: { ...b.shared, key: firstNamespace }, apply: async () => {} });
  assert.equal(original.conflicts()[0].local, 'Local first-conflict'); original.close();
  const durable = [first, second].map(item => fs.readFileSync(item.file, 'utf8'));
  first.release(); second.release();
  await Promise.all([first, second].map(item => assert.rejects(item.operation, /closed before resolving/)));
  assert.deepEqual([first, second].map(item => fs.readFileSync(item.file, 'utf8')), durable);
});

test('a tick resumed after closing cannot overwrite a new instance’s outbox', async t => {
  const { a, b } = fixture(t);
  a.edit('note', 'first-note', 'First edit');
  const file = a.sync.file;
  let release, started, blocked = false;
  const held = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (name, ...args) => {
    if (!blocked && name.startsWith(file + '.') && name.endsWith('.tmp')) { blocked = true; started(); await held; }
    return open(name, ...args);
  });
  const old = a.sync, syncing = old.tick(); await began;
  a.restart(); a.edit('note', 'second-note', 'Fresh edit after closing');
  assert.throws(() => old.save(), /destination changed/);
  assert.throws(() => old.capture('note', machine, 'late-note', 'Stale write'), /destination changed/);
  release(); await assert.rejects(syncing, /destination changed/);
  assert.equal(a.calls.filter(call => call.method === 'state-push').length, 0);
  a.restart(); assert.equal(a.sync.pending(), true);
  assert.deepEqual(a.sync.state.pending.map(op => op.id), ['first-note', 'second-note']);
  await a.sync.tick(); await b.sync.tick();
  assert.equal(b.local.get(stateKey('note', machine, 'second-note')), 'Fresh edit after closing');
});

test('a failed close checkpoint surfaces the error and still cancels late writes', async t => {
  const { a, b } = fixture(t), key = stateKey('note', machine, 'close-failure');
  a.edit('note', 'close-failure', 'Original'); await a.sync.tick(); await b.sync.tick();
  a.edit('note', 'close-failure', 'Remote version'); b.edit('note', 'close-failure', 'Keep local version');
  await a.sync.tick(); await b.sync.tick();
  const file = b.sync.file;
  let release, started;
  const held = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (name, ...args) => {
    if (name.startsWith(file + '.') && name.endsWith('.tmp')) { started(); await held; }
    return open(name, ...args);
  });
  const resolving = b.sync.resolve(key, 'remote'); await began;
  const before = fs.readFileSync(file, 'utf8'), openSync = fs.openSync;
  t.mock.method(fs, 'openSync', (name, ...args) => {
    if (name === file + '.tmp') throw new Error('Disk unavailable during close');
    return openSync(name, ...args);
  });
  assert.throws(() => b.sync.close(), /Disk unavailable during close/);
  assert.throws(() => b.edit('note', 'late-note', 'Stale edit'), /destination changed/);
  release(); await assert.rejects(resolving, /Disk unavailable during close/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('stale push and upload responses retain the original outbox and cannot continue against another destination', async t => {
  for (const method of ['state-push', 'blob-prepare', 'blob-put']) await t.test(method, async t => {
    const { a, b } = fixture(t), namespace = a.shared.key, call = a.shared.bridge.call;
    if (method === 'state-push') a.edit('note', 'stale-push', 'Original queued text');
    else {
      const id = a.sync.keepBlob(Buffer.from('Original queued image'));
      a.edit('draft', 'stale-upload', { ...draft('Original queued text'), images: [{ hash: id, mime: 'image/png', name: 'a.png' }] });
    }
    let release, started;
    const held = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
    a.shared.bridge.call = async (name, args) => { const result = await call(name, args); if (name === method) { started(); await held; } return result; };
    const syncing = a.sync.tick(); await began;
    const oldFile = a.sync.file, bytes = fs.readFileSync(oldFile), calls = a.calls.length;
    a.shared.key = 'fixture-server:/changed-while-awaiting'; release();
    await assert.rejects(syncing, error => { a.sync.failed(error); return error.code === 'SYNC_DESTINATION_CHANGED'; });
    assert.equal(a.calls.length, calls); assert.equal(a.sync.error, null); assert.deepEqual(fs.readFileSync(oldFile), bytes);
    a.shared.key = namespace; a.shared.bridge.call = call; a.restart(); await a.sync.tick(); await b.sync.tick();
    const id = method === 'state-push' ? 'stale-push' : 'stale-upload', kind = method === 'state-push' ? 'note' : 'draft';
    const value = b.local.get(stateKey(kind, machine, id));
    assert.equal(typeof value === 'string' ? value : value.text, 'Original queued text'); assert.equal(a.sync.pending(), false);
  });
});

test('stale pull and image responses cannot apply entries or advance a replacement namespace journal', async t => {
  for (const method of ['state-pull', 'blob-get']) await t.test(method, async t => {
    const { a, b } = fixture(t), call = a.shared.bridge.call;
    if (method === 'state-pull') b.edit('note', 'old-incoming', 'Old server note');
    else {
      const id = b.sync.keepBlob(Buffer.from('Old server image'));
      b.edit('draft', 'old-incoming', { ...draft('Old server draft'), images: [{ hash: id, mime: 'image/png', name: 'a.png' }] });
    }
    await b.sync.tick();
    let release, started;
    const held = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
    a.shared.bridge.call = async (name, args) => { const result = await call(name, args); if (name === method) { started(); await held; } return result; };
    const syncing = a.sync.tick(); await began;
    a.shared.key = 'fixture-server:/replacement-incoming'; a.sync.load();
    a.edit('note', 'new-namespace', 'Keep current destination'); a.sync.save();
    const replacement = a.sync.state, file = a.sync.file, bytes = fs.readFileSync(file);
    release(); await assert.rejects(syncing, /destination changed/);
    assert.equal(a.sync.state, replacement); assert.deepEqual(fs.readFileSync(file), bytes); assert.equal(replacement.cursor, 0);
    assert.equal(a.local.has(stateKey(method === 'state-pull' ? 'note' : 'draft', machine, 'old-incoming')), false);
    assert.equal(Object.values(replacement.entries).some(entry => entry.id === 'old-incoming'), false);
  });
});

test('structured transient server failures retry the same operation after cooldown and restart, while constraint errors stay paused', async t => {
  const { a, b } = fixture(t), prepare = a.database.db.prepare.bind(a.database.db); let fail = true, now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(a.database.db, 'prepare', sql => {
    if (fail && sql.startsWith('INSERT INTO sync_entries')) { fail = false; throw Object.assign(new Error('Opaque write failure'), { code: 'ERR_SQLITE_ERROR', errcode: 13 }); }
    return prepare(sql);
  });
  a.edit('note', 'retry-storage', 'Survives temporary full storage'); const opId = a.sync.state.pending[0].opId;
  await a.sync.tick(); assert.equal(a.sync.state.pending[0].retryable, true); assert.equal(a.sync.state.pending[0].retryAt, now + 60000);
  const count = a.calls.filter(call => call.method === 'state-push').length; a.restart();
  now += 59999; await a.sync.tick(); assert.equal(a.calls.filter(call => call.method === 'state-push').length, count);
  now++; await a.sync.tick(); await b.sync.tick();
  assert.equal(b.local.get(stateKey('note', machine, 'retry-storage')), 'Survives temporary full storage');
  assert.deepEqual(a.calls.filter(call => call.method === 'state-push').map(call => call.args.operations[0].opId), [opId, opId]);
  t.mock.restoreAll();
  const invalid = operation('pin', 'permanent', 'invalid');
  const [rejected] = a.database.request('state-push', { operations: [invalid], isolateErrors: true }, 'computer-0').result;
  assert.equal(rejected.retryable, false);
  t.mock.method(a.database.db, 'prepare', sql => { if (sql.startsWith('INSERT INTO sync_entries')) throw Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 19 }); return prepare(sql); });
  const [constraint] = a.database.request('state-push', { operations: [operation('note', 'constraint', 'value')], isolateErrors: true }, 'computer-0').result;
  assert.equal(constraint.retryable, false, 'a real constraint code must not be reclassified from its message');
});

test('corrected drafts escape missing attachment ancestors only after atomic receipt and revision proof', async t => {
  for (const scenario of ['remove', 'replace', 'replace-bounded', 'concurrent', 'lost-ack']) await t.test(scenario, async t => {
    const { a, b } = fixture(t), key = stateKey('draft', machine, 'corrected');
    a.edit('draft', 'corrected', draft('Shared original')); await a.sync.tick(); await b.sync.tick();
    const bytes = Buffer.from('Old missing image'), id = a.sync.keepBlob(bytes);
    const replacement = ['replace', 'replace-bounded'].includes(scenario) ? Array.from({ length: scenario === 'replace-bounded' ? 6 : 1 }, (_, index) => ({ hash: a.sync.keepBlob(Buffer.from('Valid replacement ' + index)), name: index + '.png', mime: 'image/png' })) : [];
    a.edit('draft', 'corrected', { ...draft('Old attachment'), images: [{ hash: id, name: 'old.png', mime: 'image/png' }] });
    const root = a.sync.state.pending[0], call = a.shared.bridge.call; let corrected = false, lost = false;
    fs.unlinkSync(a.sync.blobFile(id));
    a.shared.bridge.call = async (method, args) => {
      const result = await call(method, args);
      if (method === 'blob-prepare' && !corrected) {
        corrected = true; a.edit('draft', 'corrected', { ...draft('Keep corrected text'), images: replacement });
        a.sync.state.pending.at(-1).localDraftTarget = { cwd: '/private/folder' };
        if (scenario === 'concurrent') { b.edit('draft', 'corrected', draft('Genuine remote edit')); await b.sync.tick(); }
      }
      if (method === 'state-recover') assert.equal(args.operation.localDraftTarget, undefined);
      if (method === 'state-recover' && scenario === 'lost-ack' && !lost) { lost = true; throw new Error('Recovery ACK lost'); }
      return result;
    };
    await a.sync.tick(); assert.equal(a.sync.state.pending.length, 2); assert.ok(root.blobError);
    if (scenario === 'lost-ack') { await assert.rejects(a.sync.tick(), /Recovery ACK lost/); a.restart(); }
    await a.sync.tick();
    if (scenario === 'replace-bounded') {
      assert.equal(a.sync.state.pending.length, 2); assert.equal(a.calls.filter(call => call.method === 'blob-put').length, 4);
      assert.equal(a.calls.some(call => call.method === 'state-recover'), false);
      await a.sync.tick();
    }
    if (scenario === 'concurrent') {
      assert.equal(a.sync.state.pending.length, 2); assert.equal(a.sync.conflicts()[0].local.text, 'Keep corrected text');
      assert.equal(a.sync.conflicts()[0].remote.value.text, 'Genuine remote edit');
      await a.sync.resolve(key, 'local'); await a.sync.tick();
    }
    await b.sync.tick();
    assert.equal(b.local.get(key).text, 'Keep corrected text'); assert.equal(b.local.get(key).images.length, replacement.length);
    assert.equal(a.sync.pending(), false);
    assert.equal(a.calls.some(call => call.method === 'blob-put' && call.args.hash === id), false);
    a.database.request('blob-put', { hash: id, data: bytes.toString('base64') }, 'computer-0');
    const [late] = a.database.request('state-push', { operations: [root] }, 'computer-0').result;
    assert.equal(late.conflict, true); assert.equal(late.current.value.text, 'Keep corrected text');
  });
});

test('reattaching and typing during failed child recovery preserves the newest draft and its parent link', async t => {
  for (const phase of ['blob-prepare', 'state-recover']) await t.test(phase, async t => {
    const { a, b } = fixture(t), key = stateKey('draft', machine, 'reattached');
    const first = a.sync.keepBlob(Buffer.from('missing root image'));
    const secondBytes = Buffer.from('reattached child image'), second = a.sync.keepBlob(secondBytes);
    const image = id => ({ hash: id, name: 'image.png', mime: 'image/png' });
    const call = a.shared.bridge.call;
    let childCreated = false;
    a.shared.bridge.call = async (method, args) => {
      if (method === 'blob-prepare' && !childCreated) {
        childCreated = true;
        a.edit('draft', 'reattached', { ...draft('Failed child'), images: [image(second)] });
      }
      return call(method, args);
    };
    a.edit('draft', 'reattached', { ...draft('Failed root'), images: [image(first)] });
    fs.unlinkSync(a.sync.blobFile(first)); fs.unlinkSync(a.sync.blobFile(second));
    await a.sync.tick(); await a.sync.tick();
    assert.equal(a.sync.state.pending.length, 2);
    assert.ok(a.sync.state.pending.every(op => op.blobError));
    let edited = false;
    a.shared.bridge.call = async (method, args) => {
      if (method === phase && !edited) {
        edited = true; a.sync.keepBlob(secondBytes);
        a.edit('draft', 'reattached', { ...draft('Newest reattached text'), images: [image(second)] });
      }
      return call(method, args);
    };
    if (phase === 'state-recover') a.database.request('blob-put', { hash: second, data: secondBytes.toString('base64') }, 'computer-0');
    await a.sync.tick();
    assert.equal(edited, true);
    await a.sync.tick(); await b.sync.tick();
    assert.equal(b.local.get(key).text, 'Newest reattached text');
    assert.deepEqual(b.local.get(key).images, [image(second)]);
    assert.equal(a.sync.pending(), false);
    assert.deepEqual(a.sync.queueErrors(), []);
  });
});

test('manual metadata retry retains parent revisions and cannot make malformed values valid', async t => {
  const { a } = fixture(t), key = stateKey('pin', machine, 'manual-retry');
  a.edit('pin', 'manual-retry', 'invalid'); await a.sync.tick();
  const op = a.sync.state.pending[0], base = op.base, id = op.opId;
  a.sync.retry(key); await a.sync.tick();
  assert.equal(a.sync.state.pending[0].opId, id); assert.equal(a.sync.state.pending[0].base, base);
  assert.match(a.sync.queueErrors()[0].message, /Invalid synced marker/);
});

test('draft recovery accepts a committed ancestor receipt but never rebases across an unrelated current version', async t => {
  const { a } = fixture(t), root = operation('draft', 'receipt-proof', draft('Committed parent'), 'committed-parent');
  const [saved] = a.database.request('state-push', { operations: [root] }, 'computer-0').result;
  const child = operation('draft', 'receipt-proof', draft('Corrected child'), 'corrected-child', null);
  const accepted = a.database.request('state-recover', { operation: child, ancestors: [root.opId], base: 0 }, 'computer-0').result;
  assert.ok(accepted.revision > saved.revision); assert.equal(accepted.current.value.text, 'Corrected child');
  const next = operation('draft', 'receipt-proof', draft('Another child'), 'another-child', null);
  const rejected = a.database.request('state-recover', { operation: next, ancestors: [root.opId], base: 0 }, 'computer-0').result;
  assert.equal(rejected.conflict, true); assert.equal(rejected.current.value.text, 'Corrected child');
  assert.throws(() => a.database.request('state-recover', { operation: { ...next, id: 'different-chat' }, ancestors: [root.opId], base: 0 }, 'computer-0'), /another conversation/);
});
