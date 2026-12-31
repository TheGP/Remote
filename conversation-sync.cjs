const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { stateKey, hash, blobGraceMs, encodeShortcutLimits } = require('./sync-state.cjs');
const { normalizeShortcuts, restoredShortcut } = require('./preferences.cjs');
const { draftKey } = require('./drafts.cjs');
const { writePrivate } = require('./shared-schedules.cjs');

function sharedValue(kind, value) {
  if (kind === 'shortcuts' && Array.isArray(value)) return value.map(restoredShortcut);
  return kind === 'draft' && value?.inheritEffort === true && value.effort !== '' ? { ...value, effort: '' } : value;
}
function localEntry(entry) {
  return entry?.kind === 'shortcuts' ? { ...entry, value: sharedValue(entry.kind, entry.value) } : entry;
}
const sameSharedValue = (kind, left, right) => isDeepStrictEqual(sharedValue(kind, left), sharedValue(kind, right));

function rebaseShortcutEdit(state, op, entry) {
  const base = state.entries[op.key];
  if (op.kind !== 'shortcuts' || !base || base.revision !== op.base || entry?.key !== op.key ||
      entry.revision <= op.base || !sameSharedValue('shortcuts', base.value, entry.value)) return false;
  op.base = entry.revision;
  return true;
}

function retryShortcutLimits(state, op, { current, revision }) {
  // A replayed receipt may still have an inherited limit. Retry only that change, once.
  if (op.retriedWorkflowLimits || current?.revision !== revision || !Array.isArray(current?.value)) return false;
  const visible = current.value.map(item => item?.workflow?.maxIterationsV2 > 10
    ? { ...item, workflow: { ...item.workflow, maxIterationsV2: 10 } } : item);
  if (!sameSharedValue('shortcuts', op.value, visible)) return false;
  const id = randomUUID();
  for (const next of state.pending) if (next.parent === op.opId) next.parent = id;
  Object.assign(op, { opId: id, base: revision, retriedWorkflowLimits: true });
  return true;
}

function outgoingOperation({ localThread, localDraftTarget, ...op }) {
  if (op.kind === 'thread' && localThread?.moved) op.moveProject = true;
  return op;
}

function sameThreadContent(left, right) {
  return left && right && left.updatedAt === right.updatedAt && left.preview === right.preview
    && isDeepStrictEqual({ ...left, project: right.project, name: right.name }, { ...right, project: right.project });
}

function canAdvanceThread(op, previous, entry) {
  return previous && entry?.value && previous.revision < entry.revision && op.observedThreadRevision === previous.revision
    && (op.value?.updatedAt > entry.value.updatedAt || sameThreadContent(previous.value, entry.value));
}

function advanceThread(op, previous, entry) {
  op.observedThreadRevision = entry.revision;
  if (!op.localThread?.moved && entry.value.project !== undefined) op.value.project = entry.value.project;
  if (entry.previousName === (op.value.name ?? '') && op.value.name !== entry.value.name) op.staleThreadName = entry.previousName;
  if (entry.manualName || previous.name !== entry.value.name || op.staleThreadName !== undefined || !op.value.name) {
    op.value.name = entry.value.name;
  }
}

function legacyCursor(state, cursor) {
  for (const failure of Object.values(state.applyErrors || {})) {
    if (Number.isSafeInteger(failure.revision)) cursor = Math.min(cursor, Math.max(0, failure.revision - 1));
  }
  return cursor;
}

function diskState(state) {
  const pullCursor = Math.max(state.cursor, state.pullCursor || 0), cursor = legacyCursor(state, pullCursor);
  // Older builds must pull failed records again; newer builds retry them separately.
  if (cursor < pullCursor) return { ...state, cursor, pullCursor };
  if (state.pullCursor === undefined) return state;
  const saved = { ...state, cursor };
  delete saved.pullCursor;
  return saved;
}

class ConversationSync {
  constructor({ directory, shared, apply, replay, applyShortcutMove, legacyDraftApplied, recoverPendingEdits, canDiscardDraft, changed = () => {}, log = () => {} }) {
    Object.assign(this, { directory, shared, apply, replay, applyShortcutMove, legacyDraftApplied, recoverPendingEdits, canDiscardDraft, changed, log });
    this.namespace = null; this.running = false; this.error = null;
    this.snapshotWrites = new Map(); this.syncWrites = new Map(); this.writeSequence = 0;
    this.resolutions = new Set();
    this.applyRetries = new Map();
    this.applyErrorsDirty = false;
    this.applySuccesses = new WeakMap(); this.applySequence = 0;
    this.threadMetadataClock = 0;
    this.threadMetadataFloor = 0;
    this.threadMetadataVersions = new Map();
    this.threadProjectVersions = new Map();
  }
  load() {
    if (this.namespace === this.shared.key) return;
    if (this.state?.pending.some(op => !this.awaitingThreadCatalog(op))) throw new Error('Finish syncing conversation changes before choosing another server or folder.');
    if (this.state && (this.dirty || this.applyErrorsDirty || this.snapshotWrites.has(this.file))) this.save();
    const file = path.join(this.directory, hash(this.shared.key) + '.json');
    const state = this.readState(file);
    const savedCursor = state.cursor;
    state.cursor = Math.max(state.cursor, state.pullCursor || 0);
    delete state.pullCursor;
    // Recover against the incoming snapshot before committing the namespace switch.
    const previous = this.state;
    this.state = state;
    let migrated;
    try { migrated = this.recoverPendingEdits?.(state); }
    catch (error) { this.state = previous; throw error; }
    this.namespace = this.shared.key;
    this.file = file;
    this.applyRetries.clear();
    this.threadMetadataVersions.clear();
    this.threadProjectVersions.clear();
    this.threadMetadataFloor = ++this.threadMetadataClock;
    // Migrate failed records that older builds stored as observed revisions.
    for (const [key, failure] of Object.entries(state.applyErrors || {})) {
      const entry = state.entries[key];
      if (entry?.revision === failure.revision) {
        const replayed = savedCursor >= entry.revision && failure.entry && isDeepStrictEqual(entry, failure.entry)
          && !state.conflicts[key] && !state.pending.some(op => op.key === key)
          && (entry.kind !== 'draft' || !entry.value || this.legacyDraftApplied?.(entry));
        if (replayed) delete state.applyErrors[key];
        else { failure.entry ||= entry; delete state.entries[key]; }
        migrated = true;
      } else if (entry?.revision > failure.revision || !failure.entry) {
        delete state.applyErrors[key];
        migrated = true;
      }
    }
    for (const key of Object.keys(state.bindings)) {
      const [machine, id] = JSON.parse(key);
      const project = this.receivedEntry(stateKey('project', machine, id));
      if (project?.mergedInto && this.moveMergedBinding(project)) migrated = true;
    }
    if (migrated || savedCursor !== legacyCursor(state, state.cursor)) { this.markApplyErrorsDirty(); this.save(); }
    if (this.normalizeQueue()) this.savePending();
  }
  readState(file) {
    let state = { version: 1, cursor: 0, entries: {}, pending: [], conflicts: {}, bindings: {}, seeded: false };
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (value.version !== 1 || !Array.isArray(value.pending) || !value.entries || !value.conflicts || !value.bindings) throw new Error('Invalid saved conversation sync state.');
      state = value;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    delete state.blobs;
    try {
      const outbox = JSON.parse(fs.readFileSync(file + '.outbox', 'utf8'));
      if (!Number.isSafeInteger(outbox.sequence) || !Array.isArray(outbox.pending) || !outbox.conflicts) throw new Error('Invalid saved conversation outbox.');
      if (outbox.sequence > (state.sequence || 0)) Object.assign(state, outbox);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return state;
  }
  checkWorkflowLimits(op, remote) {
    if (op.parent || !Array.isArray(op.unconfirmedWorkflowLimits) || this.state.conflicts[op.key]) return;
    if (Array.isArray(remote?.value)) {
      // Full lists bypass the server's legacy merge, so recover omitted settings before encoding.
      const saved = new Map(remote.value.filter(item => item?.workflow).map(item => [item.id, restoredShortcut(item)]));
      const uncertain = new Set(op.unconfirmedWorkflowLimits);
      let conflict = false;
      const merged = op.value.map(item => {
        const previous = saved.get(item?.id);
        if (!previous || !item?.workflow) return item;
        const workflow = { ...previous.workflow, ...restoredShortcut(item).workflow };
        const updated = { ...item, workflow };
        if (workflow.maxIterations === 10 && item.workflow.maxIterationsV2 === undefined && previous.workflow.maxIterations > 10) {
          // Only unchanged shortcuts inherit the limit hidden by an older desktop.
          const visible = { ...previous, workflow: { ...previous.workflow, maxIterations: 10 } };
          if (!isDeepStrictEqual(updated, visible)) return updated;
          if (uncertain.has(item.id)) conflict = true;
          else return previous;
        }
        return updated;
      });
      try { op.value = normalizeShortcuts(merged); }
      catch { conflict = true; }
      if (conflict) {
        this.state.conflicts[op.key] = { remote };
        return;
      }
    } else op.value = sharedValue('shortcuts', op.value);
    encodeShortcutLimits(op);
    delete op.unconfirmedWorkflowLimits;
  }
  normalizeQueue() {
    const before = JSON.stringify(this.state.pending), ids = new Map(), roots = new Map();
    this.state.pending = this.state.pending.map(op => op && typeof op === 'object' && !Array.isArray(op) ? op : { original: op });
    const failures = new Map(), parents = new Set();
    for (const op of this.state.pending) {
      if (op.parent) parents.add(op.parent);
      if (op.retryable && op.retryAt <= Date.now()) { delete op.error; delete op.retryable; delete op.retryAt; }
      try {
        const key = stateKey(op.kind, op.machine, op.id);
        if (!op.key) op.key = key;
        if (op.key !== key || typeof op.opId !== 'string' || !op.opId || op.opId.length > 1000 || /[\x00-\x1f\x7f]/.test(op.opId) || op.value === undefined) throw new Error('Invalid saved conversation edit.');
        const lists = [op.value?.images, op.value?.blobs];
        if (lists.some(list => list !== undefined && !Array.isArray(list)) || lists.flatMap(list => list || []).some(blob => !blob || typeof blob.hash !== 'string' || !/^[a-f0-9]{64}$/.test(blob.hash))) throw new Error('Invalid saved conversation attachments.');
        if (op.blobError) {
          try { if (hash(fs.readFileSync(this.blobFile(op.blobError))) === op.blobError) { delete op.error; delete op.blobError; } } catch {}
        }
        if (ids.has(op.opId)) { failures.set(ids.get(op.opId), 'Duplicate saved edit identity.'); throw new Error('Duplicate saved edit identity.'); }
        ids.set(op.opId, op);
      } catch (error) { failures.set(op, error.message); }
      if (!op.parent && op.key) {
        if (roots.has(op.key)) failures.set(op, 'Saved edits have no verified parent link.'); else roots.set(op.key, op);
      }
    }
    const check = (op, seen = new Set()) => {
      if (failures.has(op)) return failures.get(op);
      if (seen.has(op)) return 'Saved edits have a cyclic parent link.';
      if (seen.size >= 1000) return 'Saved edit chain is too long to verify.';
      if (op.error) return op.error;
      if (!op.parent) return Number.isSafeInteger(op.base) && op.base >= 0 ? null : 'Saved edit has no verified server revision.';
      const parent = ids.get(op.parent);
      if (!parent || parent.key !== op.key) return 'Saved edit’s parent is missing or belongs to another conversation.';
      op.base = null;
      seen.add(op); return check(parent, seen);
    };
    this.state.pending = this.state.pending.filter(op => {
      const failure = check(op);
      if (failure) {
        op.invalid = failure;
        return true;
      }
      delete op.invalid;
      if (op.kind === 'shortcuts') {
        encodeShortcutLimits(op, true);
        this.checkWorkflowLimits(op, this.receivedEntry(op.key));
      }
      if (op.kind !== 'draft' || op.value?.inheritEffort !== true || op.sent) return true;
      const base = this.state.entries[op.key];
      if (!op.parent && !parents.has(op.opId) && !op.stale && !this.state.conflicts[op.key] && !this.state.applyErrors?.[op.key]
          && base?.revision === op.base && sameSharedValue(op.kind, op.value, base?.value)) return false;
      op.value = sharedValue(op.kind, op.value);
      return true;
    });
    return before !== JSON.stringify(this.state.pending);
  }
  queueErrors() {
    this.load();
    const pending = this.state.pending.filter(op => op.invalid || op.error).map(op => ({ key: op.key, kind: op.kind, machine: op.machine, id: op.id, message: op.invalid || op.error }));
    const incoming = Object.entries(this.state.applyErrors || {}).flatMap(([key, failure]) => {
      const entry = failure.entry;
      return entry ? [{ key, kind: entry.kind, machine: entry.machine, id: entry.id, message: failure.message }] : [];
    });
    return [...pending, ...incoming];
  }
  retry(key) {
    this.checkOpen();
    this.load();
    const pending = this.state.pending.filter(op => op.key === key);
    for (const op of pending) { delete op.error; delete op.retryable; delete op.retryAt; }
    this.applyRetries.delete(key);
    if (this.normalizeQueue() || pending.length) this.savePending();
    this.changed(); this.soon(); return this.queueErrors();
  }
  startSave(state, file) {
    if (state === this.state) this.dirty = true;
    state.sequence = (state.sequence || 0) + 1;
    const write = { id: ++this.writeSequence, state, file, sequence: state.sequence };
    if (state === this.state) this.latestSave = write;
    return write;
  }
  finishSave(write) {
    // An edit captured during the write may have persisted a newer outbox.
    if (write.state.sequence !== write.sequence || write.file === this.file && write.state !== this.state) return;
    if (this.latestSave === write && write.state === this.state) {
      this.dirty = false; this.applyErrorsDirty = false;
    }
    try { fs.unlinkSync(write.file + '.outbox'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  save(state = this.state, file = this.file) {
    this.checkOpen();
    const write = this.startSave(state, file);
    const marker = { id: write.id };
    this.syncWrites.set(file, marker);
    try { writePrivate(file, diskState(state)); }
    catch (error) { marker.error = error; throw error; }
    this.finishSave(write);
  }
  saveAsync() {
    const { state, file } = this;
    this.checkState(state, this.namespace);
    const write = this.startSave(state, file), json = JSON.stringify(diskState(state));
    const superseded = () => {
      const newer = this.syncWrites.get(file);
      if (!newer || newer.id < write.id) { this.checkOpen(); return false; }
      if (newer.error) throw newer.error;
      return true;
    };
    const persist = async () => {
      if (superseded()) return;
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        const handle = await fs.promises.open(temp, 'wx', 0o600);
        try { await handle.writeFile(json); await handle.sync(); } finally { await handle.close(); }
        if (superseded()) return;
        fs.renameSync(temp, file);
        if (process.platform !== 'win32') {
          const directory = await fs.promises.open(path.dirname(file), 'r');
          try { await directory.sync(); } finally { await directory.close(); }
        }
        if (!superseded()) this.finishSave(write);
      } finally { await fs.promises.rm(temp, { force: true }); }
    };
    const previous = this.snapshotWrites.get(file);
    const queued = {};
    queued.promise = (previous ? previous.promise.catch(() => {}).then(persist) : persist()).finally(() => {
      if (this.snapshotWrites.get(file) === queued) this.snapshotWrites.delete(file);
    });
    this.snapshotWrites.set(file, queued);
    return queued.promise;
  }
  savePending(pending = this.state.pending) {
    this.checkOpen();
    const dirty = this.dirty;
    this.dirty = true; this.state.sequence = (this.state.sequence || 0) + 1;
    const outbox = this.file + '.outbox';
    const value = { sequence: this.state.sequence, pending, conflicts: this.state.conflicts };
    try { writePrivate(outbox, value); }
    catch (error) {
      // A directory sync can fail after the outbox was replaced.
      if (pending === this.state.pending) throw error;
      let saved;
      try { saved = fs.readFileSync(outbox, 'utf8'); } catch { throw error; }
      if (saved !== JSON.stringify(value)) throw error;
      return;
    }
    this.dirty = dirty;
  }
  pending({ excludeWaitingTitles = false } = {}) {
    this.load();
    return this.state.pending.some(op => !excludeWaitingTitles || !this.awaitingThreadCatalog(op));
  }
  awaitingThreadCatalog(op) {
    return op.kind === 'threadName' && !op.value?.id && !this.receivedEntry(op.key)?.value;
  }
  receivedEntry(key) {
    const entry = this.state?.entries[key], failed = this.state?.applyErrors?.[key]?.entry;
    return failed && (!entry || failed.revision >= entry.revision) ? failed : entry;
  }
  mergedProject(machine, id, revision = 0) {
    for (;;) {
      const project = this.receivedEntry(stateKey('project', machine, id));
      if (!project?.mergedInto || project.revision <= revision) return id;
      id = project.mergedInto;
      revision = project.revision;
    }
  }
  moveMergedBinding({ machine, id, mergedInto, revision }) {
    const { bindings } = this.state, key = JSON.stringify([machine, id]);
    const binding = bindings[key];
    if (!binding) return false;
    const target = this.mergedProject(machine, mergedInto), destination = JSON.stringify([machine, target]);
    const current = bindings[destination];
    // Flattened redirects can arrive together. Prefer an explicit folder, then the latest source.
    const inherited = binding.inherited || { id, revision };
    if (current) {
      if (!current.inherited || current.inherited.revision >= inherited.revision) return false;
      const { inherited: displaced, ...folder } = current;
      bindings[JSON.stringify([machine, displaced.id])] = { ...folder, id: displaced.id };
    }
    bindings[destination] = { ...binding, id: target, inherited };
    delete bindings[key];
    return true;
  }
  finishProjectMerge(op, entry) {
    const { bindings } = this.state;
    const key = id => JSON.stringify([op.machine, id]);
    const binding = bindings[key(op.value.target)] || Object.values(bindings).find(item =>
      item.mergeSource === op.id && item.mergeSteps?.[0]?.id === op.value.target && bindings[key(item.id)] === item);
    if (binding?.mergeSource !== op.id) return;
    const { mergeSource, replaced, mergeSteps = [], ...folder } = binding;
    if (binding.id === entry.mergedInto) {
      bindings[key(binding.id)] = folder;
      return;
    }
    const index = mergeSteps.findIndex(step => step.id === entry.mergedInto);
    if (index >= 0) {
      binding.mergeSource = entry.mergedInto;
      binding.mergeSteps = mergeSteps.slice(index + 1);
      return;
    }
    // A competing merge won. Restore the displaced folders before following it.
    if (replaced) bindings[key(binding.id)] = replaced;
    else delete bindings[key(binding.id)];
    for (const step of mergeSteps) if (step.replaced) bindings[key(step.id)] = step.replaced;
    bindings[key(mergeSource)] = { ...folder, id: mergeSource };
  }
  receivedEntries() {
    const entries = Object.values(this.state.entries);
    const failures = this.state.applyErrors;
    if (!failures || !Object.keys(failures).length) return entries;
    return entries.map(entry => this.receivedEntry(entry.key)).concat(Object.values(failures).map(failure => failure.entry).filter(entry => entry && !this.state.entries[entry.key]));
  }
  otherMessagePinSources(keys) {
    const sources = new Map();
    let names;
    try { names = fs.readdirSync(this.directory); } catch (error) { if (error.code === 'ENOENT') return sources; throw error; }
    const files = new Set(names.filter(name => /^[a-f0-9]{64}\.json(?:\.outbox)?$/.test(name)).map(name => name.replace(/\.outbox$/, '')));
    for (const name of files) {
      const file = path.join(this.directory, name);
      if (file === this.file) continue;
      const state = this.readState(file);
      const pending = new Map(state.pending.filter(op => keys.has(op.key)).map(op => [op.key, op]));
      for (const key of keys) {
        const entry = state.entries[key], failed = state.applyErrors?.[key]?.entry;
        const latest = failed && (!entry || failed.revision >= entry.revision) ? failed : entry;
        const value = (pending.get(key) || latest)?.value;
        if (!value) continue;
        if (!sources.has(key)) sources.set(key, []);
        sources.get(key).push({ namespace: name.slice(0, 64), value });
      }
    }
    return sources;
  }
  pinSourceLookup(entries) {
    const keys = new Set(entries.filter(entry => entry?.kind === 'messagePin').map(entry => entry.key));
    let sources, failure;
    return () => {
      if (failure) throw failure;
      try { return sources ??= this.otherMessagePinSources(keys); }
      catch (error) { failure = error; throw error; }
    };
  }
  entries(kind, machine) {
    this.load(); return this.receivedEntries().filter(entry => entry.kind === kind && (!machine || entry.machine === machine) && entry.value !== null);
  }
  canCapture() {
    this.load();
    return this.shared.enabled || fs.existsSync(this.file) || fs.existsSync(this.file + '.outbox');
  }
  markThreadMetadata(key) {
    this.threadMetadataVersions.set(key, ++this.threadMetadataClock);
  }
  threadValue(key, pending) {
    const received = this.receivedEntry(key)?.value;
    if (!pending) return received;
    const writes = pending.kind === 'threadName' ? this.state.pending.findLast(op => op.kind === 'thread' && op.key === key) : pending;
    if (received === null && !writes?.restore) return null;
    if (pending.kind !== 'threadName') return pending.value;
    const value = writes ? writes.value : received ?? (pending.value.id ? pending.value : undefined);
    return value && { ...value, name: pending.value.name };
  }
  capture(kind, machine, id, value, seed = false, observedTurn, stale = false, { localShortcutMove = false, removedWorkflowIds = [], operationId, observedThread = false, localThread, localDraftTarget, restore = false } = {}) {
    this.checkOpen();
    if (!this.canCapture()) return;
    this.load();
    const key = stateKey(kind, machine, id), current = this.state.entries[key];
    const pending = localShortcutMove || operationId || kind === 'draft' ? this.state.pending.slice() : this.state.pending;
    if (operationId && pending.some(op => op.opId === operationId && op.key === key)) return true;
    const previous = pending.findLast(op => op.key === key);
    const known = this.receivedEntry(key);
    if (seed && (known || previous) || !previous && sameSharedValue(kind, known?.value ?? null, value) && !(kind === 'thread' && value === null && !known)) return;
    if (previous && !stale && kind === 'draft' && value?.inheritEffort === true && sameSharedValue(kind, previous.value, value)) {
      const target = previous.localDraftTarget, writeId = localDraftTarget?.writeId;
      if (writeId && target && writeId !== target.writeId && draftKey(target) === draftKey(localDraftTarget)) {
        pending[pending.indexOf(previous)] = { ...previous, localDraftTarget: { ...target, writeId } };
        this.savePending(pending);
        target.writeId = writeId;
      }
      return;
    }
    const op = { kind, machine, id, key, opId: operationId || randomUUID(), base: previous ? null : current?.revision || 0, value: structuredClone(sharedValue(kind, value)), seed, ...(observedTurn ? { observedTurn } : {}) };
    if (kind === 'shortcuts') encodeShortcutLimits(op);
    if (kind === 'threadName') localThread ||= previous?.localThread;
    if (restore) op.restore = true;
    if (kind === 'thread' && value === null && !known && previous) op.archivedThread = this.threadValue(key, previous) ?? previous.archivedThread;
    if (localThread) op.localThread = localThread;
    if (localDraftTarget) op.localDraftTarget = structuredClone(localDraftTarget);
    if (observedThread) op.observedThreadRevision = known?.revision || 0;
    if (observedThread && previous?.staleThreadName !== undefined && previous.value.name === value.name) op.staleThreadName = previous.staleThreadName;
    if (stale || previous?.stale) op.stale = true;
    if (kind === 'shortcuts') {
      const removed = new Set([...previous?.removedWorkflowIds || [], ...removedWorkflowIds]);
      for (const item of value) if (item.workflow) removed.delete(item.id);
      if (removed.size) op.removedWorkflowIds = [...removed];
    }
    if (localShortcutMove) op.localShortcutMove = true;
    const archiveAfterRename = kind === 'thread' && value === null && previous?.kind === 'threadName' && !previous.error && !this.awaitingThreadCatalog(previous);
    if (previous && !archiveAfterRename && (!previous.restore || value === null) && (!previous.sent || previous.error) && (previous.kind === kind || kind === 'thread' && value === null)) {
      op.base = previous.base; if (previous.parent) op.parent = previous.parent;
      pending[pending.indexOf(previous)] = op;
    } else { if (previous) op.parent = previous.opId; pending.push(op); }
    if (kind === 'thread' || kind === 'threadName') this.markThreadMetadata(key);
    this.savePending(pending);
    this.state.pending = pending; this.soon();
    return true;
  }
  pendingShortcutMove() {
    const key = stateKey('shortcuts', 'access:local', 'shortcuts');
    const op = this.state?.pending.findLast(op => op.key === key);
    return op?.localShortcutMove && !op.invalid ? localEntry(op) : null;
  }
  retryShortcutMove() {
    const move = this.pendingShortcutMove();
    if (!move) return true;
    try { if (this.applyShortcutMove?.(move.value)) this.changed(); }
    catch (error) { this.log('conversation.shortcut-move.save-failed', { error: error.message }); return false; }
    return true;
  }
  soon() {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick().catch(error => this.failed(error)), 500); this.timer.unref();
  }
  failed(error) { if (error.code === 'SYNC_DESTINATION_CHANGED') return; this.error = error.message; this.log('conversation.sync.failed', { error: error.message }); this.changed(); }
  checkOpen() {
    if (this.closed) throw Object.assign(new Error('Conversation sync destination changed.'), { code: 'SYNC_DESTINATION_CHANGED' });
  }
  checkState(state, namespace) {
    this.checkOpen();
    if (state !== this.state || namespace !== this.namespace || namespace !== this.shared.key) throw Object.assign(new Error('Conversation sync destination changed.'), { code: 'SYNC_DESTINATION_CHANGED' });
  }
  blobFile(id) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid draft attachment identity.');
    return path.join(this.directory, 'blobs', id);
  }
  keepBlob(data) {
    this.checkOpen();
    const id = hash(data), file = this.blobFile(id);
    if (!fs.existsSync(file) || hash(fs.readFileSync(file)) !== id) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const descriptor = fs.openSync(file + '.tmp', 'w', 0o600);
      try { fs.writeFileSync(descriptor, data); fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
      fs.renameSync(file + '.tmp', file);
      if (process.platform !== 'win32') {
        const directory = fs.openSync(path.dirname(file), 'r');
        try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
      }
    }
    return id;
  }
  pruneBlobs(now = Date.now()) {
    if (this.closed || this.nextBlobGc && now < this.nextBlobGc) return;
    if (!fs.existsSync(this.directory)) { this.nextBlobGc = now + blobGraceMs; return; }
    const refs = new Set();
    const remember = value => { for (const image of [...value?.images || [], ...value?.blobs || []]) refs.add(image.hash); };
    const rememberState = state => {
      for (const entry of Object.values(state.entries || {})) remember(entry.value);
      for (const failure of Object.values(state.applyErrors || {})) remember(failure.entry?.value);
      for (const op of state.pending || []) remember(op.value);
      for (const conflict of Object.values(state.conflicts || {})) remember(conflict.remote?.value);
      for (const record of Object.values(state.localHistory || {})) for (const snapshot of record.preservedSnapshots || []) remember(snapshot.manifest);
    };
    rememberState(this.state);
    for (const { pending, saved } of this.resolutions) {
      for (const op of pending) remember(op.value);
      remember(saved.remote?.value);
    }
    for (const file of fs.readdirSync(this.directory)) if (/^[a-f0-9]{64}\.json(?:\.outbox)?$/.test(file)) rememberState(JSON.parse(fs.readFileSync(path.join(this.directory, file), 'utf8')));
    const directory = path.join(this.directory, 'blobs');
    if (fs.existsSync(directory)) for (const file of fs.readdirSync(directory)) {
      if (!/^[a-f0-9]{64}(?:\.tmp)?$/.test(file) || refs.has(file.slice(0, 64))) continue;
      const target = path.join(directory, file), stat = fs.lstatSync(target);
      if (stat.isFile() && stat.mtimeMs < now - blobGraceMs) fs.unlinkSync(target);
    }
    this.nextBlobGc = now + blobGraceMs;
  }
  async images(value, download = false) {
    const state = this.state, namespace = this.namespace;
    const result = []; let bytes = 0;
    if (!Array.isArray(value?.images || []) || value?.images?.length > 10) throw new Error('Invalid shared draft attachments.');
    for (const image of value?.images || []) {
      const file = this.blobFile(image.hash);
      if (download && !fs.existsSync(file)) {
        const blob = await this.shared.bridge.call('blob-get', { hash: image.hash });
        this.checkState(state, namespace);
        const data = Buffer.from(blob.data, 'base64');
        if (data.length > 20 * 1024 * 1024 || hash(data) !== image.hash) throw new Error('Shared attachment checksum does not match.');
        this.keepBlob(data);
      }
      const data = fs.readFileSync(file);
      if (hash(data) !== image.hash) { fs.unlinkSync(file); throw new Error('Cached draft attachment checksum does not match.'); }
      bytes += data.length;
      if (bytes > 20 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.mime)) throw new Error('Shared draft attachments exceed their size or type limits.');
      result.push({ name: image.name, url: `data:${image.mime};base64,${data.toString('base64')}` });
    }
    return result;
  }
  applyEntry(entry, context) {
    const state = this.state, namespace = this.namespace;
    this.checkState(state, namespace);
    const latestRevision = () => Math.max(state.entries[entry.key]?.revision || 0, state.applyErrors?.[entry.key]?.revision || 0);
    if (latestRevision() > entry.revision) return false;
    if (entry.kind === 'project' && entry.mergedInto) {
      const merge = context?.projectMerge || state.pending.find(op => op.kind === 'projectMerge' && op.key === entry.key);
      if (merge) this.finishProjectMerge(merge, entry);
      this.moveMergedBinding(entry);
    }
    if (entry.kind === 'thread') {
      const previous = this.receivedEntry(entry.key);
      // Keep the last local title and project for chats archived on another computer.
      const archivedThread = previous?.value ?? previous?.archivedThread;
      if (entry.value === null && archivedThread) entry.archivedThread ??= archivedThread;
      if (previous && entry.revision > previous.revision) {
        for (const op of state.pending) {
          if (op.key === entry.key && canAdvanceThread(op, previous, entry)) advanceThread(op, previous.value, entry);
        }
      }
      if (context?.acknowledgedThread !== true && (previous?.revision !== entry.revision || !isDeepStrictEqual(previous?.value, entry.value))) {
        this.markThreadMetadata(entry.key);
        if (previous?.value ? previous.value.project !== entry.value?.project : entry.value?.project) {
          this.threadProjectVersions.set(entry.machine, this.threadMetadataClock);
        }
      }
    }
    if (entry.kind === 'thread' && entry.value === null) {
      if (!state.pending.some(op => op.key === entry.key && op.restore && op.base === entry.revision)) {
        state.pending = state.pending.filter(op => op.key !== entry.key);
      }
      delete state.conflicts[entry.key];
    }
    const pending = state.pending.find(op => op.key === entry.key);
    if (pending && entry.kind === 'shortcuts' && !state.conflicts[entry.key]) rebaseShortcutEdit(state, pending, entry);
    if (state.conflicts[entry.key]) state.conflicts[entry.key] = { remote: entry };
    if (pending || state.conflicts[entry.key]) {
      const failure = state.applyErrors?.[entry.key];
      if (failure) {
        if (failure.revision < entry.revision) this.recordApplyError(entry, failure.message, state, namespace);
      } else if (state.entries[entry.key]?.revision !== entry.revision) state.entries[entry.key] = entry;
      return false;
    }
    const finish = applied => {
      this.checkState(state, namespace);
      if (latestRevision() <= entry.revision) {
        const failure = state.applyErrors?.[entry.key];
        if (applied === false && failure) this.recordApplyError(entry, failure.message, state, namespace);
        else {
          if (applied !== false || state.entries[entry.key]?.revision !== entry.revision) state.entries[entry.key] = entry;
          if (applied !== false) this.applySuccesses.set(entry, ++this.applySequence);
          this.clearApplyError(entry.key);
        }
      }
      return applied;
    };
    const finalize = applied => {
      if (!context?.commits) return finish(applied);
      context.commits.push({ commit: () => finish(applied), fail: error => this.recordApplyError(entry, error, state, namespace) });
      return applied;
    };
    const applied = this.apply(localEntry(entry), this, context);
    return applied?.then ? applied.then(finalize) : finalize(applied);
  }
  markApplyErrorsDirty() {
    this.state.sequence = (this.state.sequence || 0) + 1;
    this.dirty = true; this.applyErrorsDirty = true;
  }
  clearApplyError(key) {
    if (!this.state.applyErrors?.[key]) return;
    delete this.state.applyErrors[key]; this.applyRetries.delete(key); this.markApplyErrorsDirty();
  }
  recordApplyError(entry, error, state, namespace) {
    this.checkState(state, namespace);
    if (error?.code === 'SYNC_DESTINATION_CHANGED') throw error;
    if (Math.max(state.entries[entry.key]?.revision || 0, state.applyErrors?.[entry.key]?.revision || 0) > entry.revision) return false;
    const removed = state.entries[entry.key]?.revision === entry.revision;
    if (removed) delete state.entries[entry.key];
    const failure = { revision: entry.revision, message: error?.message || String(error), entry };
    if (removed || !isDeepStrictEqual(state.applyErrors?.[entry.key], failure)) {
      (state.applyErrors ||= {})[entry.key] = failure;
      this.markApplyErrorsDirty();
      this.log('conversation.sync.apply-failed', { key: entry.key, error: failure.message });
    }
    this.applyRetries.set(entry.key, Date.now() + 60000);
    return false;
  }
  applyIncoming(entry, context) {
    const state = this.state, namespace = this.namespace;
    const started = this.applySequence;
    const failed = error => {
      this.checkState(state, namespace);
      const current = state.entries[entry.key];
      if (error?.code !== 'SYNC_DESTINATION_CHANGED' && current?.revision >= entry.revision && this.applySuccesses.get(current) > started) return false;
      return this.recordApplyError(entry, error, state, namespace);
    };
    try {
      const applied = this.applyEntry(entry, context);
      return applied?.then ? applied.catch(failed) : applied;
    } catch (error) { return failed(error); }
  }
  async tick() {
    if (this.closed || !this.shared.enabled || this.running) return;
    this.load(); this.running = true;
    const namespace = this.namespace, state = this.state;
    const current = () => this.checkState(state, namespace);
    const checkpoint = async () => { await this.saveAsync(); current(); };
    const acknowledgedDraft = (op, result) => op.kind === 'draft' && result.current.revision === result.revision;
    const persistSent = () => {
      if (this.dirty || !fs.existsSync(this.file)) return checkpoint();
      this.savePending();
    };
    try {
      let shortcutMoveReady = this.retryShortcutMove();
      if (this.dirty) await checkpoint();
      await this.shared.online();
      current();
      let changed = false;
      if (this.normalizeQueue()) this.savePending();
      const ready = () => {
        const merges = new Set();
        for (const op of state.pending) if (op.kind === 'projectMerge' && !op.error && !op.invalid) merges.add(op.key);
        return state.pending.filter((op, index) => {
          if (op.parent || op.invalid || op.error || !Number.isSafeInteger(op.base) || state.conflicts[op.key] || this.resolving(op.key)) return false;
          if (!shortcutMoveReady && op.kind === 'shortcuts' || this.awaitingThreadCatalog(op)) return false;
          // Existing edits precede a merge. New chats wait for the confirmed destination.
          if (op.kind === 'projectMerge') return !state.pending.some((write, position) => {
            if (write.machine !== op.machine) return false;
            if (write.kind === 'projectMerge') return position < index && write.value?.target === op.id;
            if (write.kind !== 'thread' && write.kind !== 'threadName') return false;
            if (write.sent && write.value?.project === op.id) return true;
            const current = write.kind === 'thread' && !write.localThread?.moved && this.receivedEntry(write.key)?.value;
            return current && (write.value?.project === op.id || current.project === op.id);
          });
          if (merges.size && !op.sent && (op.kind === 'thread' || op.kind === 'threadName') && op.value?.project && (op.localThread?.moved || !this.receivedEntry(op.key))) {
            const project = this.mergedProject(op.machine, op.value.project);
            return !merges.has(stateKey('project', op.machine, project));
          }
          return true;
        });
      };
      const attachments = op => [...op.value?.images || [], ...op.value?.blobs || []];
      const reject = (op, result) => {
        op.error = result.error;
        if (result.retryable) { op.retryable = true; op.retryAt = Date.now() + 60000; }
        changed = true;
      };
      const small = () => ready().filter(op => op.kind !== 'history' && !attachments(op).length).slice(0, 50);
      const push = async operations => {
        current();
        if (operations.some(op => op.kind === 'shortcuts') && !this.retryShortcutMove()) {
          shortcutMoveReady = false;
          operations = operations.filter(op => op.kind !== 'shortcuts');
        }
        if (!operations.length) return;
        for (const op of operations) {
          if (!op.sent && op.localThread?.moved && op.value?.project) op.value.project = this.mergedProject(op.machine, op.value.project);
          op.sent = true;
        }
        await persistSent(); current();
        const outgoing = operations.map(outgoingOperation);
        const results = await this.shared.bridge.call('state-push', { operations: outgoing, isolateErrors: true });
        current();
        const context = { pinSourceLookup: this.pinSourceLookup(results.map(result => result.current)) };
        for (const result of results) {
          const op = this.state.pending.find(op => op.opId === result.opId);
          if (!op) continue;
          if (result.error) { reject(op, result); continue; }
          if (result.conflict && rebaseShortcutEdit(state, op, result.current)) {
            state.entries[op.key] = result.current;
            continue;
          }
          if (result.seeded && op.kind === 'thread' && canAdvanceThread(op, this.receivedEntry(op.key), result.current)) {
            await this.applyIncoming(result.current, context);
            changed = true;
            continue;
          }
          // A current receipt confirms the parent. The next edit carries the complete shortcut list.
          const supersededShortcut = op.kind === 'shortcuts' && result.current?.key === op.key && result.current.revision === result.revision
            && state.pending.some(next => next.parent === op.opId && next.key === op.key && !next.invalid);
          const limitMismatch = op.kind === 'shortcuts' && op.explicitWorkflowLimits && !result.conflict && !result.seeded && !supersededShortcut
            && !sameSharedValue('shortcuts', op.value, result.current?.value);
          if (limitMismatch && retryShortcutLimits(state, op, result)) {
            changed = true;
            continue;
          }
          if (result.conflict || limitMismatch || result.seeded && ['draft', 'shortcuts', 'history', 'note'].includes(op.kind) && !sameSharedValue(op.kind, op.value, result.current?.value)) {
            if (['unread', 'completion'].includes(op.kind)) {
              this.state.pending = this.state.pending.filter(item => item !== op);
              for (const next of this.state.pending) if (next.parent === op.opId) { next.base = result.current?.revision || 0; delete next.parent; }
              if (result.current) await this.applyIncoming(result.current, context);
            } else {
              this.state.conflicts[op.key] = { remote: result.current };
              if (result.current?.value?.images?.length) await this.images(result.current.value, true);
            }
          } else {
            this.state.pending = this.state.pending.filter(item => item !== op);
            const thread = result.current?.kind === 'thread' && result.current.value;
            const acknowledgedThread = thread && result.current.revision === result.revision && sameSharedValue('thread', op.value, thread);
            // A retry can return a newer title or project for the same message.
            const canAdvance = acknowledgedThread || !result.seeded && sameThreadContent(op.value, thread);
            const move = op.kind === 'thread' && op.localThread?.moved;
            for (const next of this.state.pending) {
              if (next.key !== op.key) continue;
              // Retire inherited move intent without clearing a second explicit move.
              if (move && next.localThread?.moved === move && (move !== true || next.value.project === op.value.project)) delete next.localThread;
              if (next.observedThreadRevision !== undefined && next.observedThreadRevision === (op.observedThreadRevision ?? op.base)
                  && (canAdvance || thread && next.value?.updatedAt > thread.updatedAt)) {
                advanceThread(next, op.value, result.current);
              }
              if (next.parent !== op.opId) continue;
              if (op.kind === 'threadName' && next.kind === 'thread' && next.value) {
                if (canAdvance) next.value.name = thread.name;
                next.observedThreadRevision ??= canAdvance ? result.current.revision : op.base;
              }
              next.base = result.revision;
              delete next.parent;
              if (next.kind === 'shortcuts') this.checkWorkflowLimits(next, result.current);
            }
            if (result.current) await this.applyIncoming(result.current, {
              ...context, acknowledgedThread,
              acknowledgedDraft: acknowledgedDraft(op, result),
              projectMerge: op.kind === 'projectMerge' ? op : undefined
            });
          }
          current();
          changed = true;
        }
        await checkpoint();
      };
      const pull = async () => {
        let more;
        do {
          current();
          const page = await this.shared.bridge.call('state-pull', { cursor: this.state.cursor });
          current();
          const context = { pinSourceLookup: this.pinSourceLookup(page.entries) };
          for (const entry of page.entries) { await this.applyIncoming(entry, context); current(); changed = true; }
          if (page.cursor !== state.cursor || !page.more && state.partialPullStart !== undefined) {
            if (page.more) state.partialPullStart ??= state.cursor;
            else delete state.partialPullStart;
            state.cursor = page.cursor;
            await checkpoint();
          }
          more = page.more;
        } while (more);
      };
      await push(small()); await pull();
      const retryAt = key => this.applyRetries.get(key) || 0;
      const due = Object.entries(this.state.applyErrors || {}).filter(([key]) => retryAt(key) <= Date.now()).sort(([a], [b]) => retryAt(a) - retryAt(b));
      const retryBatch = due.slice(0, 20), retryContext = { pinSourceLookup: this.pinSourceLookup(retryBatch.map(([, failure]) => failure.entry)) };
      for (const [key, failure] of retryBatch) {
        if (this.state.applyErrors?.[key] !== failure || retryAt(key) > Date.now()) continue;
        const entry = failure.entry;
        if (!entry || (this.state.entries[key]?.revision || 0) > failure.revision) { this.clearApplyError(key); changed = true; continue; }
        if (this.state.pending.some(op => op.key === key) || this.state.conflicts[key] || this.resolving(key)) { this.applyRetries.set(key, Date.now() + 60000); continue; }
        await this.applyIncoming(entry, retryContext); current(); changed ||= this.state.applyErrors?.[key] !== failure;
      }
      let uploaded = 0, recoveryPending = false;
      const upload = async op => {
        op.sent = true; delete op.error; delete op.blobError; await persistSent(); current();
        const hashes = [...new Set(attachments(op).map(image => image.hash))];
        let unavailable = false, yielded = false;
        for (let offset = 0; offset < hashes.length; offset += 500) {
          const { missing } = await this.shared.bridge.call('blob-prepare', { hashes: hashes.slice(offset, offset + 500) });
          current();
          for (const id of missing) {
            if (uploaded >= 4) { yielded = true; break; }
            let data;
            try {
              data = fs.readFileSync(this.blobFile(id));
              if (hash(data) !== id) throw new Error('Cached conversation attachment checksum does not match.');
            } catch (error) {
              op.error = error.message; op.blobError = id; changed = unavailable = true;
              if (op.kind === 'draft' && this.state.pending.some(next => next.parent === op.opId && !next.error)) recoveryPending = true;
              await checkpoint(); break;
            }
            await this.shared.bridge.call('blob-put', { hash: id, data: data.toString('base64') });
            current();
            uploaded++;
            await push(small()); await pull();
          }
          if (unavailable || yielded) break;
        }
        return { unavailable, yielded };
      };
      for (const root of this.state.pending.filter(op => op.kind === 'draft' && !op.parent && op.blobError)) {
        const chain = this.state.pending.filter(op => op.key === root.key), latest = chain.at(-1);
        if (latest === root || !Number.isSafeInteger(root.base) || root.base < 0 || this.state.conflicts[root.key] || [latest.value?.images, latest.value?.blobs].some(list => list !== undefined && !Array.isArray(list))) continue;
        let node = latest; const seen = new Set();
        while (node && node !== root && !seen.has(node)) { seen.add(node); node = chain.find(op => op.opId === node.parent); }
        if (node !== root || seen.size !== chain.length - 1 || chain.some(op => op !== root && op.error && !op.blobError)) continue;
        const { unavailable, yielded } = await upload(latest);
        if (unavailable) continue;
        if (yielded) { recoveryPending = true; break; }
        const result = await this.shared.bridge.call('state-recover', { operation: outgoingOperation(latest), ancestors: chain.slice(0, -1).map(op => op.opId), base: root.base });
        current();
        if (result.error) reject(latest, result);
        else if (result.conflict || result.seeded && !sameSharedValue(latest.kind, latest.value, result.current?.value)) this.state.conflicts[root.key] = { remote: result.current };
        else {
          this.state.pending = this.state.pending.filter(op => !chain.includes(op));
          for (const next of this.state.pending) if (next.parent === latest.opId) { next.base = result.revision; delete next.parent; }
          if (result.current) await this.applyIncoming(result.current, { acknowledgedDraft: acknowledgedDraft(latest, result) });
          current();
        }
        changed = true; await checkpoint(); await push(small()); await pull();
      }
      for (const op of ready().filter(op => op.kind === 'history' || attachments(op).length).slice(0, 5)) {
        if (!this.state.pending.includes(op) || this.state.conflicts[op.key]) continue;
        const { unavailable, yielded } = await upload(op);
        if (!unavailable && !yielded) await push([op]);
        await push(small()); await pull();
        if (yielded) break;
      }
      if (this.dirty) await checkpoint();
      const recovered = Boolean(this.error); this.error = null;
      try { this.pruneBlobs(); } catch (error) { this.log('conversation.blob-cleanup.failed', { error: error.message }); }
      if (changed || recovered) this.changed();
      if (ready().length || recoveryPending) this.soon();
      else {
        const retryAt = Math.min(...this.state.pending.filter(op => op.retryable).map(op => op.retryAt));
        if (Number.isFinite(retryAt)) { clearTimeout(this.timer); this.timer = setTimeout(() => this.tick().catch(error => this.failed(error)), Math.max(500, retryAt - Date.now())); this.timer.unref(); }
      }
    } finally { this.running = false; }
  }
  async resolve(key, choice, version, afterRemote) {
    this.checkOpen();
    this.load(); const state = this.state, namespace = this.namespace, file = this.file, saved = state.conflicts[key];
    if (!saved || !['local', 'remote', 'discard'].includes(choice)) throw new Error('This draft conflict is no longer available.');
    if (this.resolving(key)) throw new Error('This conflict is already being resolved.');
    const conflict = saved.remote;
    const pending = this.state.pending.filter(op => op.key === key), latest = pending.at(-1);
    if (!latest) throw new Error('Local draft was not found.');
    if (version && version !== JSON.stringify([conflict?.revision || 0, latest.opId])) throw new Error('The versions changed. Review the updated conflict before choosing.');
    let { value, removedWorkflowIds, localDraftTarget } = latest;
    if (choice === 'local' && latest.kind === 'shortcuts' && Array.isArray(conflict?.value)) {
      const merged = value.slice();
      for (const remote of conflict.value) {
        if (!remote.workflow || removedWorkflowIds?.includes(remote.id)) continue;
        const index = merged.findIndex(item => item.id === remote.id);
        const local = merged[index];
        if (!local) merged.push(remote);
        else if (!local.workflow) {
          if (local.mode === 'fill' && local.label === remote.label && local.prompt === remote.prompt) merged[index] = remote;
          else removedWorkflowIds = [...removedWorkflowIds || [], remote.id];
        }
      }
      value = normalizeShortcuts(merged.map(restoredShortcut));
      if (sameSharedValue('shortcuts', value, conflict.value)) choice = 'remote';
    }
    const draft = latest.kind === 'draft';
    const discard = choice === 'discard';
    if (discard && (!draft || !version || !this.canDiscardDraft?.(latest))) throw new Error('This draft is no longer an old folder conflict.');
    const resolution = { key, file, saved, pending, held: draft && !discard };
    const current = () => {
      if (resolution.cancelled) throw new Error('Conversation sync closed before resolving the conflict.');
      this.checkState(state, namespace);
    };
    if (draft || choice === 'remote') this.resolutions.add(resolution);
    try {
      const remote = conflict || { key, kind: latest.kind, machine: latest.machine, id: latest.id, value: null, revision: 0 };
      if (draft && !discard) {
        // Keep both versions recoverable until the draft and attachments are saved.
        const selected = choice === 'local' ? { ...remote, value } : remote;
        const applied = await this.apply(selected, this, { draftChoice: latest });
        current();
        if (applied === false || state.pending.findLast(op => op.key === key) !== latest || state.conflicts[key]?.remote?.revision !== conflict?.revision) {
          throw new Error('The versions changed. Review the updated conflict before choosing.');
        }
        localDraftTarget = applied?.localDraftTarget ?? localDraftTarget;
        resolution.held = false;
      }
      state.pending = state.pending.filter(op => op.key !== key); delete state.conflicts[key];
      if (conflict) state.entries[key] = conflict; else delete state.entries[key];
      if (draft || choice === 'local') this.clearApplyError(key);
      if (discard) await this.saveAsync();
      else if (choice === 'local') {
        this.capture(latest.kind, latest.machine, latest.id, value, false, undefined, false, { localShortcutMove: latest.localShortcutMove === true, removedWorkflowIds, localDraftTarget });
      }
      else {
        if (!draft) {
          await this.saveAsync(); current();
          await this.applyEntry(remote);
          current();
        }
        if (afterRemote) await afterRemote();
        current();
      }
    } catch (error) {
      if (!resolution.cancelled) this.restoreResolution(resolution);
      throw error;
    } finally { this.resolutions.delete(resolution); }
    if (!discard) await this.saveAsync();
    current(); this.changed(); this.soon();
  }
  resolving(key) { return [...this.resolutions].some(resolution => resolution.file === this.file && resolution.key === key); }
  restoreResolution({ key, file, saved, pending, held }) {
    if (held) return;
    const state = file === this.file ? this.state : this.readState(file);
    const retained = state.pending.filter(op => op.key !== key || !pending.some(previous => previous.opId === op.opId));
    const newer = retained.find(op => op.key === key && !op.parent);
    if (newer) { newer.base = null; newer.parent = pending.at(-1).opId; }
    state.pending = [...pending, ...retained];
    const remote = state.entries[key];
    state.conflicts[key] = remote && remote.revision > (saved.remote?.revision || 0) ? { remote } : saved;
    this.save(state, file);
  }
  conflicts() {
    this.load(); return Object.entries(this.state.conflicts).map(([key, conflict]) => {
      const latest = this.state.pending.findLast(op => op.key === key);
      return { key, remote: localEntry(conflict.remote), local: localEntry(latest)?.value, localDraftTarget: latest?.localDraftTarget, version: JSON.stringify([conflict.remote?.revision || 0, latest?.opId]) };
    });
  }
  async hydrate() {
    this.load(); const state = this.state, namespace = this.namespace;
    const entries = this.receivedEntries();
    const pinSourceLookup = this.pinSourceLookup(entries);
    const apply = (entry, context) => {
      this.checkState(state, namespace);
      return this.applyIncoming(entry, { ...context, pinSourceLookup });
    };
    if (this.replay) await this.replay(entries, apply, pinSourceLookup);
    else for (const entry of entries) await apply(entry);
    this.checkState(state, namespace);
    if (this.dirty) { await this.saveAsync(); this.checkState(state, namespace); }
    this.changed();
  }
  close() {
    if (this.closed) return;
    clearTimeout(this.timer);
    let failure;
    try {
      for (const resolution of this.resolutions) {
        resolution.cancelled = true;
        try { this.restoreResolution(resolution); } catch (error) { failure ||= error; }
      }
      try { if (this.state && (this.applyErrorsDirty || this.snapshotWrites.has(this.file))) this.save(); } catch (error) { failure ||= error; }
      if (failure) throw failure;
    } finally {
      this.resolutions.clear();
      this.closed = true;
    }
  }
}
module.exports = { ConversationSync };
