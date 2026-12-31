const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { ConversationSync } = require('./conversation-sync.cjs');
const { draftKey, transferRevision } = require('./drafts.cjs');
const { stateKey, hash, validMessagePinOrder, encodeShortcutLimits } = require('./sync-state.cjs');
const { agentTarget, agentId, threadMetadata } = require('./agent-pool.cjs');
const { HistoryManager } = require('./history-manager.cjs');
const { matchesTitleText } = require('./title-icons.js');
const { messagePinSource, syncedMessagePin, restoredShortcut } = require('./preferences.cjs');

const nativePageBudget = 2, nativeCaptureBudgetMs = 16, retainedListGenerations = 2, retainedPageDepths = 3;

function newerCatalogMetadata(thread, catalog) {
  if (!(catalog?.updatedAt > (thread.updatedAt || 0))) return thread;
  return { ...thread, name: catalog.name, preview: catalog.preview, updatedAt: catalog.updatedAt };
}

function threadMetadataChanged(sync, key, observed) {
  const version = sync.threadMetadataVersions.get(key) ?? sync.threadMetadataFloor;
  return version > observed.baseline && version !== observed.writes.get(key);
}

function completionValue(status, turnId) {
  if (status === 'interrupted') return { status: 'failed', reason: 'interrupted', ...(turnId ? { turnId } : {}) };
  return status && turnId ? { status, turnId } : status;
}

function savedPreference({ kind, machine, id }, preferences) {
  switch (kind) {
    case 'thread': return preferences.archivedThreads?.[machine]?.includes(id) || false;
    case 'note': return preferences.conversationNotes?.[machine]?.[id];
    case 'finished': return preferences.finishedThreads?.[machine]?.includes(id) || false;
    case 'messagePin': {
      const [threadId, itemId] = JSON.parse(id);
      return preferences.messagePins?.[machine]?.[threadId]?.find(pin => pin.itemId === itemId);
    }
    case 'shortcuts': return preferences.shortcuts;
    case 'unread': return preferences.conversationStates?.[machine]?.unread.includes(id) || false;
    case 'completion': return preferences.conversationStates?.[machine]?.completions[id];
  }
}

function currentPinChange(preferences, entry) {
  const change = preferences.messagePinChanges?.[entry.key];
  return change && typeof change.namespace === 'string' && typeof change.opId === 'string' && /^[a-f0-9-]{36}$/.test(change.opId)
    && isDeepStrictEqual(savedPreference(entry, preferences) ?? null, change.value) ? change : null;
}

function draftProject({ id, value }) {
  const identity = JSON.parse(id);
  return value?.project || (Array.isArray(identity[1]) && identity[1][0] === 'project' ? identity[1][1] : null);
}

function draftPatch(value, images) {
  const patch = { text: value.text, images };
  for (const field of ['hours', 'repeatHours', 'model', 'effort', 'mode', 'access', 'runAt']) if (value[field] !== undefined) patch[field] = value[field];
  if (value.target.kind === 'composer') {
    patch.explicitDefault = value.explicitDefault === true;
    patch.inheritEffort = value.inheritEffort === true;
  }
  return patch;
}

class ConversationState {
  constructor({ directory, shared, pins, drafts, preferences, machine, options, connection, changed, log }) {
    Object.assign(this, { shared, pins, drafts, preferences, machine, options, connection, changed });
    this.sync = new ConversationSync({
      directory, shared, apply: (entry, sync, context) => this.apply(entry, context), changed, log,
      replay: (entries, apply, lookup) => this.replay(entries, apply, lookup),
      legacyDraftApplied: entry => this.legacyDraftApplied(entry),
      recoverPendingEdits: state => this.recoverPendingEdits(state),
      canDiscardDraft: op => this.shared.enabled && op.machine === this.machine() && this.isOldFolderDraft(op.machine, op.id, op.localDraftTarget),
      applyShortcutMove: shortcuts => this.saveShortcutOrder(shortcuts)
    });
    this.nativeProjects = new Map();
    this.savingTitles = new Map();
    this.threadPages = new Map();
    this.threadPageGeneration = 0;
    this.draftRevision = 0;
    this.history = new HistoryManager(this);
  }
  binding(id, machine = this.machine()) {
    this.sync.load();
    const { bindings, pending, cursor } = this.sync.state;
    const binding = bindings[JSON.stringify([machine, id])];
    if (binding) return binding;
    // A merge can be acknowledged before the moved conversations arrive.
    id = this.sync.mergedProject(machine, id, this.sync.state.partialPullStart ?? cursor);
    for (const op of pending) {
      if (op.kind === 'projectMerge' && op.machine === machine && op.id === id) id = op.value.target;
    }
    return bindings[JSON.stringify([machine, id])];
  }
  projectId(nativeId, machine = this.machine()) {
    this.sync.load();
    if (nativeId?.includes('sync-project:')) return agentTarget(nativeId, 'project').value.slice('sync-project:'.length);
    return Object.entries(this.sync.state.bindings).find(([key, value]) => JSON.parse(key)[0] === machine && value.nativeId === nativeId)?.[1].id;
  }
  catalog(kind, id, machine = this.machine()) { this.sync.load(); return this.sync.receivedEntry(stateKey(kind, machine, id))?.value; }
  catalogProject(value) {
    const binding = value.project && this.binding(value.project);
    const projectId = value.project ? binding?.nativeId || agentId(this.catalog('project', value.project)?.provider || value.provider, 'project', 'sync-project:' + value.project) : null;
    return { binding, projectId, needsFolder: Boolean(value.project && !binding) };
  }
  listedThreadMetadata(thread, value) {
    if (value.project) value = { ...value, project: this.sync.mergedProject(this.machine(), value.project) };
    const metadata = { ...thread, name: value.name, preview: value.preview, updatedAt: value.updatedAt };
    if (value.project === undefined) return metadata;
    const { binding, projectId, needsFolder } = this.catalogProject(value);
    if ((thread.projectId || null) === projectId) return metadata;
    return { ...metadata, projectId, sharedProject: value.project, cwd: binding?.root || thread.cwd, needsFolder, remoteOnly: needsFolder ? true : thread.needsFolder ? undefined : thread.remoteOnly };
  }
  captureProjectPath(id, root) {
    const machine = this.machine(), device = this.shared.state.device, key = JSON.stringify([id, device]);
    const pending = this.sync.state.pending.findLast(op => op.key === stateKey('projectPath', machine, key));
    const previous = pending ? pending.value : this.catalog('projectPath', key);
    const roots = [...new Set([root, ...previous?.roots || []])].slice(0, 100);
    if (pending && !pending.error && !pending.invalid && !pending.stale && isDeepStrictEqual(previous, { roots })) return;
    this.sync.capture('projectPath', machine, key, { roots });
  }
  projectPaths(id, entries = this.sync.entries('projectPath', this.machine())) {
    const binding = this.binding(id);
    if (!binding) return null;
    const roots = entries.filter(entry => JSON.parse(entry.id)[0] === id).flatMap(entry => entry.value.roots);
    for (const op of this.sync.state.pending) if (op.kind === 'projectPath' && op.machine === this.machine() && JSON.parse(op.id)[0] === id && op.value) roots.push(...op.value.roots);
    return { root: binding.root, roots: [...new Set(roots)] };
  }
  fileMapping(threadId) {
    if (!this.shared.enabled || !threadId) return null;
    const project = this.threadRecord(threadId)?.project;
    if (!project) return null;
    const mapping = this.projectPaths(project);
    if (!mapping) throw new Error('Choose this shared project’s folder on this computer before opening files.');
    return mapping;
  }
  captureProject(project, update = false) {
    if (!project?.id || !project.roots?.[0]?.path || !this.shared.enabled && (!update || !this.sync.canCapture())) return project;
    this.sync.load();
    const machine = this.machine(), provider = project.provider || agentTarget(project.id, 'project').provider;
    const id = this.projectId(project.id) || randomUUID();
    const previousRoot = this.binding(id)?.root;
    if (previousRoot) this.captureProjectPath(id, previousRoot);
    const key = JSON.stringify([machine, id]), existing = this.sync.state.bindings[key];
    const binding = { ...(existing?.nativeId === project.id ? existing : {}), id, nativeId: project.id, root: project.roots[0].path, provider };
    if (JSON.stringify(this.sync.state.bindings[key]) !== JSON.stringify(binding)) { this.sync.state.bindings[key] = binding; this.sync.save(); }
    this.captureProjectPath(id, binding.root);
    const record = { name: project.name, provider };
    if (update || !this.catalog('project', id)) this.sync.capture('project', machine, id, record, !update);
    this.nativeProjects.set(project.id, project);
    return { ...project, sharedId: id, name: this.projectName(id) || project.name };
  }
  projectName(id) {
    this.sync.load();
    const key = stateKey('project', this.machine(), id);
    const pending = this.sync.state.pending.findLast(op => op.key === key);
    return pending?.value?.name || this.sync.receivedEntry(key)?.value?.name;
  }
  projects(data) {
    if (!this.shared.enabled) return data;
    const mapped = data.map(project => this.captureProject(project));
    const providers = new Map((this.connection.listProviders?.() || []).map(provider => [provider.id, provider]));
    for (const entry of this.sync.entries('project', this.machine())) {
      const binding = this.binding(entry.id);
      if (binding && this.nativeProjects.has(binding.nativeId)) continue;
      if (binding && providers.get(binding.provider)?.connected === false) {
        const project = { id: binding.nativeId, sharedId: entry.id, provider: binding.provider, name: entry.value.name, roots: [{ path: binding.root }] };
        this.connection.project?.(binding.provider, { ...project, id: agentTarget(binding.nativeId, 'project').value });
        mapped.push(project); continue;
      }
      mapped.push({ id: agentId(entry.value.provider, 'project', 'sync-project:' + entry.id), sharedId: entry.id, provider: entry.value.provider, name: entry.value.name, roots: [], needsFolder: true });
    }
    return mapped;
  }
  hasManualTitle(id) {
    if (!this.shared.enabled) return false;
    this.sync.load();
    const key = stateKey('thread', this.machine(), id);
    return this.sync.receivedEntry(key)?.manualName || this.sync.state.pending.some(op => op.key === key && op.kind === 'threadName');
  }
  captureThreadName(id, name) {
    if (typeof name !== 'string' || !name.trim() || name.length > 500) return;
    this.sync.load();
    const machine = this.machine(), key = stateKey('thread', machine, id);
    const pending = this.sync.state.pending.findLast(op => op.key === key);
    const value = this.sync.threadValue(key, pending);
    if (!this.shared.enabled && !value) return;
    if (value !== null && (value?.name ?? pending?.value?.name) !== name) this.sync.capture('threadName', machine, id, { ...value, name });
  }
  async resolveTitle(key, name, version) {
    const sync = this.sync;
    sync.load();
    const { state, namespace } = sync, entry = sync.receivedEntry(key), session = this.connection.session;
    const changed = 'The title changed. Review the latest choices before choosing again.';
    const current = revision => this.shared.enabled && entry.machine === this.machine() && session === this.connection.session &&
      sync.receivedEntry(key)?.revision === revision && !state.pending.some(op => op.key === key && (op.kind === 'threadName' || op.value === null));
    if (entry?.kind !== 'thread' || !entry.titleChoices?.length || ![entry.value.name, ...entry.titleChoices].includes(name) || !current(version)) throw new Error(changed);
    const op = { kind: 'titleChoice', machine: entry.machine, id: entry.id, base: version, opId: randomUUID(), value: { name } };
    await this.shared.online();
    sync.checkState(state, namespace);
    if (!current(version)) throw new Error(changed);
    await this.history.verify(entry.id);
    sync.checkState(state, namespace);
    if (!current(version)) throw new Error(changed);
    const [result] = await this.shared.bridge.call('state-push', { operations: [op] });
    sync.checkState(state, namespace);
    if (result.current) await sync.applyEntry(result.current);
    const accepted = !result.conflict && result.current?.value?.name === name && current(result.revision);
    if (accepted) (state.pendingTitles ||= {})[key] = { name, revision: result.revision };
    await sync.saveAsync();
    sync.checkState(state, namespace);
    sync.changed();
    if (!accepted || !current(result.revision)) throw new Error(changed);
    await this.saveProviderTitle(key);
    sync.checkState(state, namespace);
    const latest = sync.receivedEntry(key);
    if (!latest?.value?.name || !current(latest.revision)) throw new Error(changed);
    return { name: latest.value.name };
  }
  async saveProviderTitle(key) {
    const { sync, connection } = this, { state, namespace } = sync, session = connection.session;
    const pending = state.pendingTitles?.[key], entry = sync.receivedEntry(key);
    if (!pending || !connection.ready || entry?.machine !== this.machine()) return;
    const active = this.savingTitles.get(key);
    if (active?.pending === pending) return active.promise;
    const { id, machine } = entry;
    const current = () => {
      sync.checkState(state, namespace);
      return this.shared.enabled && connection.session === session && this.machine() === machine && state.pendingTitles[key] === pending;
    };
    const matches = row => row?.manualName && row.value?.name === pending.name && row.revision >= pending.revision &&
      !state.pending.some(op => op.key === key && (op.kind === 'threadName' || op.value === null));
    const save = async () => {
      if (!current()) return;
      if (matches(sync.receivedEntry(key))) {
        await this.history.verify(id);
        if (!current()) return;
        const latest = await this.shared.bridge.call('state-get', { kind: 'thread', machine, id });
        if (!current()) return;
        if (latest && latest.revision > sync.receivedEntry(key)?.revision) {
          await sync.applyEntry(latest);
          if (!current()) return;
          sync.changed();
        }
        if (matches(latest) && matches(sync.receivedEntry(key))) await connection.call('thread/name/set', { threadId: id, name: pending.name });
      }
      if (!current()) return;
      delete state.pendingTitles[key];
      await sync.saveAsync();
    };
    const promise = active ? active.promise.then(save, save) : save();
    this.savingTitles.set(key, { pending, promise });
    try { await promise; }
    finally { if (this.savingTitles.get(key)?.promise === promise) this.savingTitles.delete(key); }
  }
  captureThreadProject(id, nativeId) {
    this.sync.load();
    const machine = this.machine(), key = stateKey('thread', machine, id);
    const pending = this.sync.state.pending.findLast(op => op.key === key);
    const value = this.sync.threadValue(key, pending);
    if (!value) return;
    let target = nativeId ? this.projectId(nativeId) : null;
    if (nativeId && !target) target = this.captureProject(this.connection.projects?.get(nativeId), true)?.sharedId;
    if (nativeId && !target) return;
    const project = target && (this.binding(target)?.mergeSource || target);
    if (value.project !== project) {
      this.sync.capture('thread', machine, id, { ...value, project }, false, undefined, false, {
        observedThread: true, localThread: { moved: randomUUID() }
      });
      this.listCatalog = null;
      this.changed();
    }
  }
  threadObservation() {
    return { baseline: this.sync.threadMetadataClock, writes: new Map() };
  }
  archived(key) {
    return this.sync.receivedEntry(key)?.value === null && !this.sync.state.pending.some(op => op.key === key && op.restore);
  }
  captureThread(thread, archived, observed, { readOnly = false } = {}) {
    if (!this.shared.enabled || !thread?.id) return thread;
    const catalogOnly = thread.remoteOnly || thread.catalogOnly;
    if (catalogOnly && !readOnly) return thread;
    archived ||= new Set(this.preferences.readForList().archivedThreads?.[this.machine()] || []);
    if (archived.has(thread.id)) return thread;
    this.sync.load();
    const key = stateKey('thread', this.machine(), thread.id), pending = this.sync.state.pending.findLast(op => op.key === key);
    const entry = this.sync.receivedEntry(key), previous = entry?.value;
    if (pending?.value === null) return thread;
    const latest = this.sync.threadValue(key, pending);
    if (previous === null) return latest ? this.listedThreadMetadata(thread, latest) : thread;
    if (catalogOnly) return latest ? this.listedThreadMetadata(thread, latest) : thread;
    thread = this.history.decorate(thread);
    const awaitingCatalog = pending?.kind === 'threadName' && !latest;
    const savedName = pending?.kind === 'threadName' ? pending.value.name :
      (entry?.manualName || (pending?.staleThreadName ?? entry?.staleName) === (thread.name ?? '')) && latest?.name;
    if (savedName && thread.name !== savedName) thread = { ...thread, name: savedName };
    if (readOnly) {
      const row = newerCatalogMetadata(thread, latest);
      return latest?.project !== undefined ? this.listedThreadMetadata(row, { ...row, project: latest.project }) : row;
    }
    if (latest && observed && (threadMetadataChanged(this.sync, key, observed) || pending?.value?.updatedAt > (thread.updatedAt || 0))) {
      this.history.observe(thread);
      return this.listedThreadMetadata(thread, latest);
    }
    // Omit unresolved mappings. A synced null means the assignment was cleared.
    let project = latest?.project;
    if (thread.projectId) project = this.projectId(thread.projectId) ?? project;
    else if (thread.projectId !== undefined && project !== undefined) project = null;
    // A provider can still list the old folder after a move on another computer.
    if (observed && previous && latest?.project !== undefined && (project !== latest.project || (project === null && thread.projectId))) {
      project = latest.project;
      thread = this.listedThreadMetadata(thread, { ...thread, project });
    }
    // A provisional folder cannot override a server-confirmed project.
    const source = project && this.binding(project)?.mergeSource;
    if (pending?.localThread?.moved) project = latest.project;
    else if (source) project = previous ? previous.project : source;
    if (project && this.catalog('project', project) === null) {
      const destination = this.sync.mergedProject(this.machine(), project);
      if (destination !== project) {
        if (pending?.localThread?.moved) project = destination;
        else if (previous) project = previous.project !== project ? previous.project : destination;
        thread = this.listedThreadMetadata(thread, { ...thread, project });
      } else if (previous) project = previous.project ?? null;
    }
    const access = this.history.owners.get(thread.id);
    if (this.history.enabled && this.history.record(thread.id) && (!access || access.owner !== this.shared.state.device)) {
      return { ...thread, name: previous?.name || thread.name, preview: previous?.preview ?? thread.preview, updatedAt: previous?.updatedAt || thread.updatedAt };
    }
    if (previous && previous.updatedAt > (thread.updatedAt || 0)) {
      this.history.observe(thread);
      return newerCatalogMetadata(thread, savedName ? { ...previous, name: savedName } : previous);
    }
    const value = threadMetadata(thread, project);
    const cwd = thread.cwd || (latest?.project === project && pending?.localThread?.cwd);
    const localThread = pending?.localThread?.moved ? pending.localThread
      : !previous && cwd && !thread.sharedProject ? { cwd } : undefined;
    if (isDeepStrictEqual(latest, value)) {
      if (pending && localThread?.cwd && pending.localThread?.cwd !== localThread.cwd) {
        pending.localThread = localThread;
        this.sync.savePending();
        this.listCatalog = null;
      }
    } else if (this.sync.capture(awaitingCatalog ? 'threadName' : 'thread', this.machine(), thread.id, value, false, undefined, false, { observedThread: !awaitingCatalog, localThread })) {
      observed?.writes.set(key, this.sync.threadMetadataVersions.get(key));
      if (!previous && thread.sharedProject && !latest) {
        this.listCatalog = null;
        this.changed();
      }
    }
    this.history.observe(thread);
    return thread;
  }
  mergedGroup(projectId) {
    const id = projectId && this.projectId(projectId);
    return id && this.sync.mergedProject(this.machine(), id) !== id;
  }
  withPendingThreads(entries) {
    const machine = this.machine();
    const rows = new Map();
    for (const op of this.sync.state.pending) {
      if (op.machine !== machine || (op.kind !== 'thread' && op.kind !== 'threadName')) continue;
      const received = this.sync.receivedEntry(op.key);
      if (received && !op.restore && (!op.localThread?.moved || received.value === null)) {
        const row = rows.get(op.id) || received;
        if (row.value && op.kind === 'threadName') rows.set(op.id, { ...row, value: { ...row.value, name: op.value.name } });
        continue;
      }
      if (!op.value?.id) {
        if (op.kind === 'thread') rows.delete(op.id);
        continue;
      }
      const project = op.value.project && this.sync.mergedProject(machine, op.value.project);
      const redirected = project !== op.value.project;
      const value = redirected ? { ...op.value, project } : op.value;
      rows.set(op.id, { kind: 'thread', machine, id: op.id, value, manualName: received?.manualName || received?.archivedThread?.manualName, revision: op.opId, cwd: redirected ? undefined : op.localThread?.cwd });
    }
    if (!rows.size) return entries;
    return entries.filter(entry => entry.kind !== 'thread' || entry.machine !== machine || !rows.has(entry.id)).concat([...rows.values()]);
  }
  threads(data, projectId, search = '', { capture = true, includeShared = true, readOnly = false, archived = new Set(this.preferences.readForList().archivedThreads?.[this.machine()] || []) } = {}) {
    data = data.filter(thread => !archived.has(thread.id));
    try {
      this.sync.load();
      data = data.filter(thread => {
        const key = stateKey('thread', this.machine(), thread.id);
        return !this.archived(key) && (!readOnly || this.sync.state.pending.findLast(op => op.key === key)?.value !== null);
      });
    } catch (error) {
      if (this.shared.enabled) throw error;
      this.sync.log('conversation.archive-cache.failed', { error: error.message });
    }
    if (!this.shared.enabled) return data;
    if (capture) {
      data = data.map(thread => this.captureThread(thread, archived));
      if (this.mergedGroup(projectId)) data = data.filter(thread => thread.projectId === projectId);
    }
    if (!includeShared) return data;
    const ids = new Set(data.map(thread => thread.id));
    const searchTerm = (search || '').toLowerCase();
    const entries = this.withPendingThreads(this.sync.entries('thread', this.machine()));
    for (const { id, value, cwd } of entries) {
      if (ids.has(id) || archived.has(id)) continue;
      if (searchTerm && !matchesTitleText(value.name || value.preview || '', searchTerm)) continue;
      const { binding, projectId: localProject, needsFolder } = this.catalogProject(value);
      if (projectId !== undefined && (localProject || null) !== (projectId || null)) continue;
      const local = this.history.record(id);
      data.push({ ...value, id, projectId: localProject, cwd: cwd || binding?.root || local?.workspace || (local?.nativeId ? this.options().localCwd : '') || '', sharedProject: value.project, needsFolder, catalogOnly: true, ...(needsFolder ? { remoteOnly: true } : local?.nativeId ? { remoteOnly: false } : {}), status: { type: 'notLoaded' } });
    }
    return data;
  }
  async threadPage(params = {}, context = {}, current = () => true) {
    const limit = params.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('Invalid conversation list page size.');
    const session = this.connection.session, launchOptions = this.connection.launchOptions;
    const machine = this.machine(), namespace = this.shared.key;
    const check = () => {
      if (!current() || !this.shared.enabled || machine !== this.machine() || namespace !== this.shared.key || session !== this.connection.session || launchOptions !== this.connection.launchOptions) throw new Error('Conversation connection changed. Refresh the list.');
    };
    check();
    const signature = JSON.stringify([{ ...params, limit: undefined, cursor: undefined }, context.provider, context.nativeOnly === true, context.readOnly === true]);
    for (const [cursor, page] of this.threadPages) if (page.session !== session || page.launchOptions !== launchOptions || page.machine !== machine || page.namespace !== namespace) this.threadPages.delete(cursor);
    const previous = params.cursor ? this.threadPages.get(params.cursor) : null;
    if (params.cursor && (!previous || previous.signature !== signature)) throw Object.assign(new Error('Conversation list expired. Refresh the list.'), { code: 'CONVERSATION_LIST_EXPIRED' });
    if (previous && context.bufferedThreadIds instanceof Set) {
      for (const row of previous.native) context.bufferedThreadIds.add(row.id);
      for (const id of previous.pendingUpdates.keys()) context.bufferedThreadIds.add(id);
    }
    const listGeneration = previous?.listGeneration ?? ++this.threadPageGeneration;
    const sort = params.sortKey === 'created_at' ? 'createdAt' : 'updatedAt';
    const direction = params.sortDirection === 'asc' ? 1 : -1;
    const prefs = this.preferences.readForList();
    const ids = !context.nativeOnly && !params.searchTerm && params.projectId && params.sortKey !== 'created_at' && prefs.threadOrders?.[machine]?.[params.projectId];
    const manual = previous ? previous.manual : ids?.length ? {
      rank: new Map(ids.map((id, index) => [id, index])), pinned: new Set(this.pins.get(this.options())), cutoff: prefs.threadOrderCutoffs?.[machine]?.[params.projectId] ?? Infinity
    } : null;
    const position = thread => manual.rank.get(thread.id) ?? (Number.isFinite(thread.createdAt) && thread.createdAt >= manual.cutoff ? -1 : Number.MAX_SAFE_INTEGER);
    const compare = (a, b) => {
      if (manual) {
        const aRank = position(a), bRank = position(b);
        const order = Number(manual.pinned.has(b.id)) - Number(manual.pinned.has(a.id)) || aRank - bRank || (aRank === -1 ? b.createdAt - a.createdAt || b.id.localeCompare(a.id) : 0);
        if (order) return order;
      }
      return direction * ((a[sort] || 0) - (b[sort] || 0));
    };
    const provider = params.provider || (!params.projectId ? context.provider : undefined);
    let archivedPrefs = prefs, archived = new Set(prefs.archivedThreads?.[machine] || []);
    const refreshArchived = () => {
      const latest = this.preferences.readForList();
      if (latest !== archivedPrefs) {
        archivedPrefs = latest;
        archived = new Set(latest.archivedThreads?.[machine] || []);
      }
    };
    let catalog = [], baseline = previous?.metadataBaseline;
    if (!previous && context.nativeOnly !== true) {
      try {
        if (typeof context.listRefresh === 'string' && context.listRefresh.length <= 100 && !params.searchTerm && Object.hasOwn(params, 'projectId')) {
          const key = JSON.stringify([context.listRefresh, machine, namespace]);
          const saved = this.listCatalog;
          if (saved?.key !== key || saved.prefs !== prefs || saved.session !== session || saved.launchOptions !== launchOptions) {
            const groups = new Map();
            for (const row of this.threads([], undefined, '', { capture: false, archived })) {
              const group = row.projectId || null;
              if (!groups.has(group)) groups.set(group, []);
              groups.get(group).push(row);
            }
            this.listCatalog = { key, prefs, session, launchOptions, groups, metadataBaseline: this.sync.threadMetadataClock };
          }
          baseline = this.listCatalog.metadataBaseline;
          catalog = this.listCatalog.groups.get(params.projectId || null) || [];
        } else catalog = this.threads([], params.projectId, params.searchTerm, { capture: false, archived });
        catalog = catalog.filter(thread => !provider || thread.provider === provider).sort((a, b) => compare(a, b) || b.id.localeCompare(a.id));
      } catch (error) { this.sync.failed(error); }
    }
    if (!previous && baseline === undefined) {
      try { this.sync.load(); baseline = this.sync.threadMetadataClock; }
      catch (error) { this.sync.failed(error); }
    }
    // Keep the original read baseline and advance it only for writes from this cursor chain.
    const metadataWrites = new Map(previous?.metadataWrites);
    const observed = baseline === undefined ? null : { baseline, writes: metadataWrites };
    const visibleId = id => !archived.has(id) && (this.sync.namespace !== namespace || !this.archived(stateKey('thread', machine, id)));
    const visible = thread => visibleId(thread.id);
    const catalogRows = new Map((previous?.catalog || catalog).map(thread => [thread.id, thread]));
    const nativeSort = previous ? previous.nativeSort : manual && ids.every(id => !visibleId(id) || catalogRows.has(id)) ? 'created_at' : params.sortKey;
    const state = previous ? {
      ...previous, metadataWrites, pageDepth: previous.pageDepth + 1, native: [...previous.native], nativeCursors: new Set(previous.nativeCursors), pendingUpdates: new Map(previous.pendingUpdates), emitted: new Map(previous.emitted), providers: new Set(previous.providers), errors: new Map(previous.errors)
    } : {
      session, launchOptions, machine, namespace, signature, listGeneration, metadataBaseline: baseline, metadataWrites, pageDepth: 1, manual, nativeSort, native: [], pendingUpdates: new Map(), emitted: new Map(), providers: new Set(), errors: new Map(), nativeCursor: null, nativeCursors: new Set(),
      nativeEnded: Boolean(params.projectId?.includes('sync-project:')), index: 0,
      catalog
    };
    if (!previous && params.searchTerm && state.catalog.length) context.onSearchTitles?.(state.catalog.slice(0, limit));
    const data = new Map(), updates = new Map();
    let nativePages = 0;
    const nativeIds = new Set(state.native.map(thread => thread.id));
    const remaining = () => limit - data.size - updates.size;
    const drainUpdates = () => {
      for (const [id, thread] of state.pendingUpdates) {
        if (!remaining()) break;
        state.pendingUpdates.delete(id);
        if (visible(thread)) updates.set(id, thread);
      }
    };
    const preferNative = (previous, thread) => !previous || previous.catalogOnly ||
      (thread.updatedAt || 0) >= (previous.updatedAt || 0) && !isDeepStrictEqual(thread, previous);
    drainUpdates();
    while (remaining() > 0) {
      while (remaining() > 0 && !state.native.length && !state.nativeEnded && nativePages < nativePageBudget) {
        if (state.nativeCursors.has(state.nativeCursor)) throw new Error('The agent repeated a list cursor.');
        state.nativeCursors.add(state.nativeCursor);
        nativePages++;
        let page;
        try { page = await this.connection.call('thread/list', { ...params, ...(nativeSort === 'created_at' && manual ? { sortKey: nativeSort, sortDirection: 'desc' } : {}), cursor: state.nativeCursor }, undefined, context); }
        catch (error) {
          check();
          if (error.code === 'CONVERSATION_LIST_EXPIRED' || previous || !error.providerErrors?.length && !state.catalog.length) throw error;
          page = { data: [], nextCursor: null, errors: error.providerErrors || [{ provider: provider || context.provider || null, message: error.message }] };
        }
        check();
        for (const id of page.providers || []) state.providers.add(id);
        for (const error of page.errors || []) state.errors.set(JSON.stringify([error.provider, error.message]), error);
        state.nativeCursor = page.nextCursor;
        state.nativeEnded = !page.nextCursor;
        let threads;
        try {
          refreshArchived();
          threads = this.threads(page.data, params.projectId, params.searchTerm, { capture: false, includeShared: false, archived });
          let deadline = performance.now() + nativeCaptureBudgetMs;
          for (let index = 0; observed && index < threads.length; index++) {
            if (index > 0 && performance.now() >= deadline) {
              await new Promise(resolve => setImmediate(resolve));
              check();
              refreshArchived();
              deadline = performance.now() + nativeCaptureBudgetMs;
            }
            threads[index] = this.captureThread(threads[index], archived, observed, context);
          }
        } catch (error) {
          check();
          this.sync.failed(error);
          threads = page.data;
        }
        const nativeRows = new Map();
        for (const row of threads) {
          if (!visible(row)) continue;
          const thread = newerCatalogMetadata(row, catalogRows.get(row.id));
          const emitted = state.emitted.get(thread.id);
          if (emitted) {
            if (!preferNative(emitted, thread)) continue;
            if (data.has(thread.id)) data.set(thread.id, thread);
            else if (updates.has(thread.id)) updates.set(thread.id, thread);
            else state.pendingUpdates.set(thread.id, thread);
            state.emitted.set(thread.id, thread);
          } else if (preferNative(nativeRows.get(thread.id), thread)) nativeRows.set(thread.id, thread);
        }
        state.native = [...nativeRows.values()].sort(compare);
        for (const id of nativeRows.keys()) nativeIds.add(id);
        drainUpdates();
      }
      if (!remaining() || !state.native.length && !state.nativeEnded) break;
      while (state.catalog[state.index] && (!visible(state.catalog[state.index]) || state.emitted.has(state.catalog[state.index].id) || nativeIds.has(state.catalog[state.index].id))) state.index++;
      const native = state.native[0], catalog = state.catalog[state.index];
      if (!native && !catalog) break;
      const fromNative = native && (!catalog || compare(native, catalog) <= 0);
      const row = fromNative ? state.native.shift() : state.catalog[state.index++];
      if (fromNative) nativeIds.delete(row.id);
      if (!visible(row)) continue;
      state.emitted.set(row.id, row);
      data.set(row.id, row);
    }
    const nextCursor = state.pendingUpdates.size || state.native.length || !state.nativeEnded || state.catalog.slice(state.index).some(thread => !state.emitted.has(thread.id) && visible(thread)) ? 'shared:' + randomUUID() : null;
    if (nextCursor) {
      this.threadPages.set(nextCursor, state);
      const peers = [...this.threadPages].filter(([, page]) => page.signature === signature);
      const generations = new Set([...new Set(peers.map(([, page]) => page.listGeneration))].sort((a, b) => b - a).slice(0, retainedListGenerations));
      generations.add(listGeneration);
      const depths = new Map();
      for (const [, page] of peers) depths.set(page.listGeneration, Math.max(depths.get(page.listGeneration) || 0, page.pageDepth));
      for (const [cursor, page] of peers) if (cursor !== nextCursor && (!generations.has(page.listGeneration) || page.pageDepth <= depths.get(page.listGeneration) - retainedPageDepths)) this.threadPages.delete(cursor);
      while (this.threadPages.size > 256) this.threadPages.delete(this.threadPages.keys().next().value);
    }
    const pendingCatalog = new Map();
    if (this.sync.namespace === namespace) {
      for (const op of this.sync.state.pending) {
        if ((op.kind === 'thread' || op.kind === 'threadName') && op.machine === machine) pendingCatalog.set(op.id, op);
      }
    }
    const listed = rows => [...rows.values()].filter(row => visible(row) && pendingCatalog.get(row.id)?.value !== null).map(row => {
      if (this.sync.namespace !== namespace) return row;
      const key = stateKey('thread', machine, row.id);
      const pending = pendingCatalog.get(row.id);
      if (!row.catalogOnly && !pending?.localThread?.moved && (!observed || !threadMetadataChanged(this.sync, key, observed))) return row;
      const latest = this.sync.threadValue(key, pending);
      if (!latest) return row;
      const thread = this.listedThreadMetadata(row, latest);
      state.emitted.set(row.id, thread);
      return thread;
    }).filter(row => params.projectId === undefined || (row.projectId || null) === (params.projectId || null));
    const rows = listed(data), changed = listed(updates), errors = [...state.errors.values()];
    return { data: rows, updates: changed, nextCursor, providers: [...state.providers], ...(errors.length ? { errors, ...(!previous && !rows.length && !changed.length && !state.providers.size ? { failed: true } : {}) } : {}) };
  }
  archivedThread(id) {
    this.sync.load();
    const key = stateKey('thread', this.machine(), id);
    const entry = this.sync.receivedEntry(key);
    return entry ? entry.archivedThread ?? entry.value : this.sync.state.pending.findLast(op => op.key === key)?.archivedThread;
  }
  restore(thread) {
    const machine = this.machine(), key = stateKey('thread', machine, thread.id);
    this.sync.load();
    const pending = this.sync.state.pending.findLast(op => op.key === key);
    if (pending?.value === null || this.sync.receivedEntry(key)?.value === null) {
      const saved = this.archivedThread(thread.id);
      const project = saved?.project !== undefined || !thread.projectId ? saved?.project : this.projectId(thread.projectId);
      const value = threadMetadata(saved ? { ...thread, ...saved, id: thread.id } : thread, project);
      this.sync.capture('thread', machine, thread.id, value, false, undefined, false, { restore: true });
    }
    this.preferences.archiveThread(machine, thread.id, false);
    this.listCatalog = null;
    this.changed();
  }
  archive(id) {
    const machine = this.machine();
    this.preferences.archiveThread(machine, id);
    try { this.sync.capture('thread', machine, id, null); }
    catch (error) { this.sync.failed(error); }
    this.changed();
  }
  async bind(id, root) {
    const machine = this.machine(), session = this.connection.session, namespace = this.shared.key, record = this.catalog('project', id);
    if (!record || typeof root !== 'string' || root.length > 4096 || !path.posix.isAbsolute(root) && !path.win32.isAbsolute(root) || /[\x00-\x1f]/.test(root)) throw new Error('Choose an existing absolute project folder.');
    const current = () => { if (machine !== this.machine() || session !== this.connection.session || namespace !== this.shared.key) throw new Error('Connection changed. Choose the project folder again.'); };
    await this.connection.call('fs/readDirectory', { path: root }, undefined, { provider: record.provider }); current();
    const key = JSON.stringify([machine, id]), saved = this.sync.state.bindings[key];
    const sameFolder = folder => folder.replace(/[\\/]+$/, '') === root.replace(/[\\/]+$/, '');
    let project = [...this.nativeProjects.values()].find(item => item.roots.some(item => sameFolder(item.path)) && (item.provider || 'codex') === record.provider);
    if (!project && saved?.mergeSource && sameFolder(saved.root)) {
      project = { id: saved.nativeId, provider: record.provider, name: record.name, roots: [{ path: root }] };
    }
    if (!project) {
      const result = await this.connection.call('project/create', { provider: record.provider, name: record.name, roots: [{ path: root }], idempotencyKey: hash(JSON.stringify([id, root])) }); current(); project = result.project;
    }
    if (!this.catalog('project', id) || this.sync.state.pending.some(op => op.kind === 'projectMerge' && op.machine === machine && op.id === id)) throw new Error('This project has been merged. Choose the current project.');
    const other = this.projectId(project.id);
    const existing = this.sync.state.bindings[key];
    let merge = existing?.mergeSource && existing.nativeId === project.id ? existing : {};
    if (other && other !== id) {
      const sourceKey = JSON.stringify([machine, other]), source = this.sync.state.bindings[sourceKey];
      merge = { mergeSource: source?.mergeSource || other, replaced: existing };
      if (source?.mergeSource) merge.mergeSteps = [...source.mergeSteps || [], { id: other, replaced: source.replaced }];
      delete this.sync.state.bindings[sourceKey];
      const pathId = JSON.stringify([other, this.shared.state.device]);
      const pending = this.sync.state.pending.findLast(op => op.kind === 'projectPath' && op.machine === machine && op.id === pathId);
      for (const oldRoot of (pending ? pending.value : this.catalog('projectPath', pathId))?.roots || []) this.captureProjectPath(id, oldRoot);
      this.sync.capture('projectMerge', machine, other, { target: id });
    }
    const previousRoot = this.binding(id)?.root;
    if (previousRoot) this.captureProjectPath(id, previousRoot);
    if (existing?.nativeId && existing.nativeId !== project.id) {
      // Keep the original disk target while the project gets a new native ID.
      for (const op of this.sync.state.pending) {
        const target = op.localDraftTarget;
        if (target?.projectId === existing.nativeId && !target.sharedProjectId && this.isOldFolderDraft(machine, op.id, target)) {
          target.sharedProjectId = id;
        }
      }
    }
    this.sync.state.bindings[key] = { ...merge, id, nativeId: project.id, root, provider: record.provider };
    this.captureProjectPath(id, root);
    this.nativeProjects.set(project.id, project); await this.sync.saveAsync(); current();
    await this.sync.hydrate(); current(); this.changed(); return { ...project, sharedId: id };
  }
  threadRecord(threadId, machine = this.machine()) {
    if (!this.shared.enabled) return null;
    const record = this.catalog('thread', threadId, machine);
    const key = stateKey('thread', machine, threadId);
    const pending = this.sync.state.pending.findLast(op => op.key === key);
    if (!pending || record && !pending.localThread?.moved) return record;
    const value = this.sync.threadValue(key, pending);
    if (!value) return record;
    const project = value.project && this.sync.mergedProject(machine, value.project);
    // An ordinary unsynced chat keeps its native workspace.
    return record === null || pending.localThread?.moved || project !== value.project ? { ...value, project } : record;
  }
  threadBinding(threadId) {
    const record = this.threadRecord(threadId);
    if (!record?.project) {
      const local = this.history.record(threadId);
      return local?.workspace ? { root: local.workspace, provider: 'codex', nativeId: null } : null;
    }
    const binding = this.binding(record.project);
    if (!binding) throw new Error('Choose this shared project’s folder on this computer before running messages.');
    return { ...binding, provider: record.provider || binding.provider };
  }
  async scheduledTask(task) {
    if (this.activeNamespace !== this.shared.key || this.activeMachine !== this.machine() || this.activeSession !== this.connection.session) return null;
    if (!this.history.canRun(task.threadId)) return null;
    const record = this.threadRecord(task.threadId, task.machine);
    const project = record?.project || this.projectId(task.message?.thread.projectId, task.machine);
    if (!project) return task.message?.thread.projectId || !record && task.originDevice !== this.shared.state.device ? null : task;
    const binding = this.binding(project, task.machine);
    if (!binding) return null;
    const provider = record?.provider || binding.provider;
    await this.connection.call('fs/readDirectory', { path: binding.root }, undefined, { provider });
    const value = structuredClone(task); value.sourceCwd = task.cwd; value.cwd = binding.root;
    if (value.message) {
      const message = value.message;
      message.thread = { ...message.thread, cwd: binding.root, projectId: binding.nativeId };
      if (message.turnSettings.sandboxPolicy?.type === 'workspaceWrite') message.turnSettings.sandboxPolicy.writableRoots = [binding.root];
      if (provider === 'codex') message.turnSettings.cwd = binding.root;
      if (task.cwd !== binding.root && message.input.some(part => !['text', 'image', 'skill'].includes(part.type))) throw new Error('This scheduled attachment needs to be reattached on this computer.');
      if (message.input.some(part => part.type === 'skill')) {
        const result = await this.connection.call('skills/list', { cwds: [binding.root] }, undefined, { provider });
        const skills = result.data.flatMap(entry => entry.skills || []);
        message.input = message.input.map(part => {
          if (part.type !== 'skill') return part;
          const skill = skills.find(skill => skill.name === part.name && skill.enabled !== false);
          if (!skill) throw new Error(`Install the scheduled skill on this computer: ${part.name}`);
          return { ...part, path: skill.path };
        });
      }
    }
    return value;
  }
  draftIdentity(target) {
    const project = this.projectId(target.projectId, target.machine) || (target.threadId && this.catalog('thread', target.threadId, target.machine)?.project) || null;
    const id = JSON.stringify([target.kind, target.threadId || (project ? ['project', project] : ['folder', hash(target.cwd)]), target.itemId || null]);
    return { id, project };
  }
  promptReserved(target) {
    const { id } = this.draftIdentity(target);
    return Boolean(this.sync.state.conflicts[stateKey('draft', target.machine, id)]);
  }
  isOldFolderDraft(machine, id, target) {
    return target?.kind === 'composer' && target.machine === machine && !target.threadId && target.projectId
      && (target.sharedProjectId || this.projectId(target.projectId, machine))
      && this.draftIdentity({ ...target, projectId: null }).id === id;
  }
  recoverPendingEdits(state) {
    let merged, savedShortcuts, changed = false;
    for (const op of state.pending) {
      if (op?.kind === 'shortcuts' && !op.explicitWorkflowLimits && !op.unconfirmedWorkflowLimits && Array.isArray(op.value)) {
        // Older outboxes omitted limit markers at 1 MiB. A later edit can change
        // the prompt or order while retaining the same explicit limits.
        const tens = op.value.filter(item => item?.workflow?.maxIterations === 10 && item.workflow.maxIterationsV2 === undefined);
        if (!tens.length || state.conflicts[op.key]) continue;
        if (!encodeShortcutLimits(op, true)) {
          savedShortcuts ??= new Map((this.preferences.readDisk().shortcuts ?? []).map(item => [item.id, item]));
          const hasLaterEdit = state.pending.some(next => next?.kind === 'shortcuts' && next.parent === op.opId);
          op.unconfirmedWorkflowLimits = [];
          for (const item of tens) {
            const saved = savedShortcuts.get(item.id);
            if (saved?.workflow?.maxIterationsV2 === 10) item.workflow.maxIterationsV2 = 10;
            // Only the latest edit can be compared with disk, regardless of shortcut order.
            else if (!hasLaterEdit && !isDeepStrictEqual(saved, item)) op.unconfirmedWorkflowLimits.push(item.id);
          }
        }
        if (op.error === 'Keep saved shortcuts within 1 MiB for sync.') delete op.error;
        changed = true;
        continue;
      }
      // Capture legacy draft identities before project bindings can move.
      if (op?.kind !== 'draft' || op.localDraftTarget !== undefined) continue;
      let identity;
      try { identity = JSON.parse(op.id); } catch { continue; }
      if (!Array.isArray(identity) || !Array.isArray(identity[1])) continue;
      const [kind, [scope, id], itemId] = identity;
      if (scope !== 'project') continue;
      // A merged project can reuse the same root under a different native ID.
      merged ??= new Set(this.sync.receivedEntries().filter(entry => entry.mergedInto)
        .map(entry => JSON.stringify([entry.machine, entry.mergedInto])));
      const project = JSON.stringify([op.machine, id]), binding = state.bindings[project];
      const key = stateKey('projectPath', op.machine, JSON.stringify([id, this.shared.state.device]));
      const record = state.pending.findLast(item => item.key === key) || this.sync.receivedEntry(key);
      const roots = record?.value?.roots;
      op.localDraftTarget = binding && !binding.mergeSource && !binding.inherited && !merged.has(project)
        && roots?.length === 1 && roots[0] === binding.root
        ? { machine: op.machine, kind, itemId, cwd: binding.root, projectId: binding.nativeId } : null;
      changed = true;
    }
    return changed;
  }
  captureDraft(target, seed = false, stale = false) {
    if (!this.sync.canCapture()) return;
    const { id, project } = this.draftIdentity(target), metadata = this.drafts.metadata(target);
    const key = stateKey('draft', target.machine, id);
    if (!target.threadId && this.sync.state.conflicts[key]) {
      // Clearing an unverified destination must not replace the conflict's local version.
      const source = this.sync.state.pending.findLast(op => op.key === key)?.localDraftTarget;
      if (!source || source.sharedProjectId || draftKey(source) !== draftKey(target)) return;
    }
    let value = null;
    if (metadata) {
      const images = metadata.images.map(image => ({ name: image.name, mime: image.mime, hash: this.sync.keepBlob(fs.readFileSync(path.join(this.drafts.folder(target), image.file))) }));
      const { version, updatedAt, resolutionId, writeId, ...saved } = metadata;
      value = { ...saved, target: { ...saved.target, cwd: '', projectId: null }, project, images };
    }
    const current = this.sync.receivedEntry(key);
    this.sync.capture('draft', target.machine, id, value, seed, undefined, stale || current?.unmappedDraft, { localDraftTarget: metadata ? { ...metadata.target, writeId: metadata.writeId } : target });
  }
  legacyDraftApplied(entry) {
    try {
      const { value, machine } = entry, project = draftProject(entry), binding = project && this.binding(project, machine);
      if (value.target.machine !== machine || project && !binding || !value.target.threadId && !binding) return false;
      const target = this.mappedDraftTarget(value.target, binding), saved = this.drafts.metadata(target);
      if (!saved || stateKey('draft', saved.target.machine, this.draftIdentity(saved.target).id) !== entry.key) return false;
      const expected = draftPatch(value, value.images || []);
      for (const [field, setting] of Object.entries(expected)) {
        if (field === 'images') continue;
        if (typeof setting === 'boolean' ? (saved[field] === true) !== setting : !isDeepStrictEqual(saved[field], setting)) return false;
      }
      const images = this.drafts.readImages(saved.target, saved.images).map((image, index) => ({
        name: image.name, mime: saved.images[index].mime, hash: hash(Buffer.from(image.url.slice(image.url.indexOf(',') + 1), 'base64'))
      }));
      return isDeepStrictEqual(images, value.images || []);
    } catch { return false; }
  }
  captureMessagePinChanges(saved) {
    let changed = false;
    this.pinChangesPending = false;
    for (const [key, change] of Object.entries(saved.messagePinChanges || {})) {
      let entry;
      try {
        const [kind, machine, id] = JSON.parse(key);
        if (kind === 'messagePin' && stateKey(kind, machine, id) === key) entry = { key, kind, machine, id };
        if (!entry || !currentPinChange(saved, entry)) { delete saved.messagePinChanges[key]; changed = true; continue; }
        if (change.namespace !== this.shared.key && !this.shared.enabled) { this.pinChangesPending = true; continue; }
        if (!this.sync.canCapture()) { this.pinChangesPending = true; continue; }
        this.sync.capture(kind, machine, id, change.value, false, undefined, false, { operationId: change.opId });
        if (change.value) (saved.messagePinSources ||= {})[key] = messagePinSource(change.value, hash(this.shared.key));
        delete saved.messagePinChanges[key]; changed = true;
      } catch (error) { this.pinChangesPending = true; this.sync.log('conversation.sync.message-pin.capture-failed', { key, error: error.message }); }
    }
    if (changed && !Object.keys(saved.messagePinChanges).length) delete saved.messagePinChanges;
    return changed;
  }
  resolveMessagePinSource(saved, key, pin, lookup, applied) {
    const source = saved.messagePinSources?.[key];
    if (source && isDeepStrictEqual(source, messagePinSource(pin, source.namespace))) return source;
    const matchesIdentity = value => pin.pinId && value.pinId === pin.pinId || isDeepStrictEqual(value, pin);
    // A recorded generation on the active server takes priority over cached copies.
    if (applied && matchesIdentity(applied)) return messagePinSource(pin, hash(this.shared.key));
    const sources = lookup();
    if (!sources) return null;
    const candidates = sources.get(key) || [];
    const other = candidates.find(({ value }) => matchesIdentity(value))
      || candidates.find(({ value }) => isDeepStrictEqual(syncedMessagePin(value, pin), pin));
    return other && messagePinSource(pin, other.namespace);
  }
  reconcileMessagePins(saved, pinSourceLookup) {
    let changed = false;
    let overflow, otherSources;
    const namespace = hash(this.shared.key);
    const latest = new Map(this.sync.state.pending.filter(op => op.kind === 'messagePin').map(op => [op.key, op]));
    for (const [machine, threads] of Object.entries(saved.messagePins || {})) for (const [threadId, pins] of Object.entries(threads)) {
      const remaining = pins.filter(pin => {
        const id = JSON.stringify([threadId, pin.itemId]);
        let key;
        try { key = stateKey('messagePin', machine, id); } catch { return true; }
        if (currentPinChange(saved, { key, kind: 'messagePin', machine, id })) return true;
        const pending = latest.get(key);
        if (pending) return pending.value !== null || pending.machine !== machine || pending.id !== id || Boolean(pending.invalid && pending.invalid !== pending.error);
        if (this.sync.receivedEntry(key)?.value !== null) return true;
        // An older build can leave a deleted bookmark in its hidden overflow.
        overflow ??= this.preferences.readDisk().messagePinOverflow || {};
        if (!overflow[machine]?.[threadId]?.some(hidden => isDeepStrictEqual(hidden, pin))) return true;
        const source = this.resolveMessagePinSource(saved, key, pin, () => {
          if (otherSources === undefined) {
            try {
              if (pinSourceLookup) otherSources = pinSourceLookup();
              else {
                const keys = new Set();
                for (const [machine, threads] of Object.entries(overflow)) for (const [threadId, pins] of Object.entries(threads)) {
                  for (const pin of pins) keys.add(stateKey('messagePin', machine, JSON.stringify([threadId, pin.itemId])));
                }
                otherSources = this.sync.otherMessagePinSources(keys);
              }
            } catch (error) { otherSources = null; this.sync.log('conversation.sync.pin-source.failed', { error: error.message }); }
          }
          return otherSources;
        }, this.sync.state.entries[key]?.value);
        if (source === null) return true;
        if (source && source.namespace !== namespace) {
          if (!isDeepStrictEqual(saved.messagePinSources?.[key], source)) { (saved.messagePinSources ||= {})[key] = source; changed = true; }
          return true;
        }
        if (saved.messagePinSources) delete saved.messagePinSources[key];
        return false;
      });
      if (remaining.length === pins.length) continue;
      if (remaining.length) threads[threadId] = remaining;
      else delete threads[threadId];
      changed = true;
    }
    return changed;
  }
  async replay(entries, apply, pinSourceLookup) {
    const commits = [];
    let batchError;
    try {
      this.preferences.batch((preferences, original) => {
        this.captureMessagePinChanges(preferences.read());
        for (const entry of entries) {
          if (entry.kind === 'draft') continue;
          if (entry.kind === 'messagePin' && entry.value === null && this.sync.state.entries[entry.key]?.revision === entry.revision && !this.sync.state.applyErrors?.[entry.key]) continue;
          const batched = entry.kind === 'thread' && (entry.value === null || this.sync.state.entries[entry.key]?.value === null) || ['note', 'finished', 'messagePin', 'shortcuts', 'unread', 'completion'].includes(entry.kind);
          const count = commits.length;
          apply(entry, { preferences, ...(batched && { commits }) });
          if (commits.length > count && isDeepStrictEqual(savedPreference(entry, original), savedPreference(entry, preferences.read()))) commits.pop().commit();
        }
        this.reconcileMessagePins(preferences.read(), pinSourceLookup);
      });
    } catch (error) {
      this.reconciledPinState = null;
      if (!commits.length) throw error;
      batchError = error;
    }
    for (const outcome of commits) {
      if (batchError) outcome.fail(batchError);
      else outcome.commit();
    }
    let drafts, draftIndexError;
    for (const entry of entries) {
      if (entry.kind !== 'draft') continue;
      if (entry.value?.target) {
        await apply(entry);
        drafts = null; draftIndexError = null;
        continue;
      }
      if (!drafts && !draftIndexError) {
        try {
          drafts = new Map();
          for (const { target } of this.drafts.list()) {
            const key = stateKey('draft', target.machine, this.draftIdentity(target).id);
            const targets = drafts.get(key) || [];
            targets.push(target); drafts.set(key, targets);
          }
        } catch (error) { drafts = null; draftIndexError = error; }
      }
      apply(entry, { draftTargets: drafts?.get(entry.key) || [], draftIndexError });
    }
  }
  apply(entry, { preferences = this.preferences, draftTargets, draftIndexError, pinSourceLookup, acknowledgedDraft, draftChoice } = {}) {
    const { kind, machine, id, value } = entry;
    if (kind === 'thread') {
      if (value === null || this.sync.state.entries[entry.key]?.value === null) preferences.archiveThread(machine, id, value === null);
    } else if (kind === 'pin') {
      if (machine === this.machine()) this.pins.set(this.options(), id, Boolean(value), 'sync');
    } else if (kind === 'note') {
      preferences.update({ conversationNote: { machine, threadId: id, text: value || '' } });
    } else if (kind === 'finished') {
      preferences.update({ finishedThread: { machine, threadId: id, finished: Boolean(value) } });
    } else if (kind === 'messagePin') {
      const identity = JSON.parse(id);
      if (!Array.isArray(identity) || identity.length !== 2) throw new Error('Invalid synced bookmark identity.');
      const [threadId, itemId] = identity;
      const saved = preferences.read();
      if (currentPinChange(saved, entry)) return false;
      const pinOrder = validMessagePinOrder(value?.pinOrder) ? value?.pinOrder : undefined;
      const local = savedPreference(entry, saved);
      if (local) {
        const unchanged = value && isDeepStrictEqual(syncedMessagePin({ ...value, pinOrder }, local), local);
        const applied = this.sync.state.entries[entry.key]?.value;
        const source = this.resolveMessagePinSource(saved, entry.key, local, () => unchanged ? new Map() : pinSourceLookup ? pinSourceLookup() : this.sync.otherMessagePinSources(new Set([entry.key])), applied);
        if (source && source.namespace !== hash(this.shared.key)) {
          preferences.saveMessagePinSource(entry.key, source, saved);
          return;
        }
        if (unchanged) {
          if (source) preferences.saveMessagePinSource(entry.key, source, saved);
          return;
        }
      }
      preferences.update({ messagePin: { ...value, machine, threadId, itemId, pinOrder, pinned: Boolean(value) } }, { fromSync: true, messagePinNamespace: this.shared.key }, saved);
    } else if (kind === 'shortcuts' && value) this.saveShortcutOrder(value, preferences);
    else if (kind === 'unread' || kind === 'completion') {
      const markers = preferences.read().conversationStates?.[machine] || { unread: [], completions: {} };
      const unread = new Set(markers.unread), completions = { ...markers.completions };
      if (kind === 'unread') { if (value) unread.add(id); else unread.delete(id); }
      else { if (value) completions[id] = value.status === 'failed' && value.reason === 'interrupted' ? 'interrupted' : value.status || value; else delete completions[id]; }
      preferences.update({ conversationState: { machine, unread: [...unread], completions } });
    } else if (kind === 'draft') {
      const newer = !draftChoice && !acknowledgedDraft && entry.revision > (this.sync.state.entries[entry.key]?.revision || 0);
      if (!value?.target) {
        const project = draftProject(entry);
        const localTargets = this.draftChoiceTargets(entry, draftChoice, project && this.binding(project, machine));
        if (draftIndexError) throw draftIndexError;
        const targets = localTargets ?? draftTargets ?? this.drafts.list().map(saved => saved.target).filter(target => target.machine === machine && this.draftIdentity(target).id === id);
        if (targets.some(target => this.drafts.deferIncoming(target, this.shared.key, newer))) return false;
        for (const target of targets) { this.drafts.clear(target); this.draftRevision++; }
        if (draftChoice) return { localDraftTarget: targets[0] };
        return;
      }
      return this.applyDraft(entry, newer, draftChoice);
    }
  }
  draftChoiceTargets(entry, choice, binding) {
    if (!choice) return;
    const target = choice.localDraftTarget;
    let current = target;
    if (!target) {
      const [kind, scope, itemId] = JSON.parse(entry.id);
      if (!Array.isArray(scope)) return;
      if (scope[0] === 'folder') {
        current = this.drafts.folderPrompt(entry.machine, scope[1], itemId);
        if (!current) throw new Error('Open the matching local draft before choosing the shared version.');
      } else {
        if (!binding) throw new Error('Choose the shared project’s folder before resolving this conflict.');
        current = { machine: entry.machine, kind, itemId };
      }
    }
    if (binding) current = { ...current, cwd: binding.root, projectId: binding.nativeId };
    if (target?.sharedProjectId || current.machine !== entry.machine || this.draftIdentity(current).id !== entry.id) throw new Error('The local draft destination changed.');
    const sameSlot = target && draftKey(target) === draftKey(current);
    if (sameSlot && target.threadId) return [current];
    const destination = this.drafts.metadata(current);
    if (destination && (destination.writeId ?? destination.resolutionId) !== choice.opId) {
      const unchanged = sameSlot && (target.writeId
        ? destination.writeId === target.writeId
        : transferRevision(destination) === transferRevision(choice.value));
      if (!unchanged) throw new Error('This folder already has another draft. Move or clear it before resolving this conflict.');
    }
    if (sameSlot) return [current];
    return target?.writeId && this.drafts.metadata(target)?.writeId === target.writeId ? [current, target] : [current];
  }
  mappedDraftTarget(target, binding) {
    const previous = this.drafts.metadata(target)?.target;
    return { ...target, cwd: binding?.root || previous?.cwd || '', projectId: binding?.nativeId || previous?.projectId || null };
  }
  async applyDraft(entry, newer, draftChoice) {
    const { key, machine, value, revision } = entry, project = draftProject(entry);
    const needsFolder = project || !value.target.threadId;
    if (needsFolder && !draftChoice && !(project && this.binding(project, machine))) {
      // A peer's folder cannot be inferred. Protect its version until the user picks one.
      if (newer) entry.unmappedDraft = true;
      return false;
    }
    if (machine !== this.machine()) return false;
    const { sync } = this, { state, namespace } = sync, session = this.connection.session;
    const images = await sync.images(value, true);
    sync.checkState(state, namespace);
    if (machine !== this.machine() || session !== this.connection.session) throw Object.assign(new Error('Conversation connection changed.'), { code: 'SYNC_DESTINATION_CHANGED' });
    if (state.pending.findLast(op => op.key === key) !== draftChoice || (sync.receivedEntry(key)?.revision || 0) > revision) return false;
    const binding = project && this.binding(project, machine);
    let [target, original] = this.draftChoiceTargets(entry, draftChoice, binding) ?? [];
    if (!binding && needsFolder && !target) {
      if (!draftChoice) {
        if (newer) entry.unmappedDraft = true;
        return false;
      }
      target = this.drafts.last(machine)?.target;
      if (!target || this.draftIdentity(target).id !== entry.id) throw new Error('Open the matching local draft before choosing the shared version.');
    }
    target ||= this.mappedDraftTarget(value.target, binding);
    const patch = draftPatch(value, images);
    if (this.drafts.deferIncoming(target, namespace, newer) || original && this.drafts.deferIncoming(original, namespace, newer)) return false;
    const saved = !draftChoice && this.drafts.metadata(target);
    if (saved?.repeatHours && patch.repeatHours === undefined) patch.repeatHours = 0;
    if (saved && isDeepStrictEqual(saved.target, target) && Object.entries(patch).every(([field, value]) => field === 'images' || isDeepStrictEqual(saved[field], value))) {
      try {
        const existing = this.drafts.readImages(target, saved.images).map(({ name, url }) => ({ name, url }));
        if (isDeepStrictEqual(existing, images)) { delete entry.unmappedDraft; return; }
      } catch { /* Replay the shared attachments when the local copy is unavailable. */ }
    }
    const written = this.drafts.save(target, patch, undefined, { replace: Boolean(draftChoice), resolutionId: draftChoice?.opId });
    if (original) this.drafts.clear(original);
    this.draftRevision++;
    delete entry.unmappedDraft;
    if (draftChoice) return { localDraftTarget: { ...target, writeId: written?.writeId } };
  }
  async seed() {
    if (!this.shared.enabled) return;
    this.sync.load(); if (this.sync.state.seeded) return;
    const prefs = this.visiblePreferences(), machine = this.machine();
    for (const id of this.pins.get(this.options())) this.sync.capture('pin', machine, id, true, true);
    for (const [machine, state] of Object.entries(prefs.conversationStates || {})) {
      for (const id of state.unread) this.sync.capture('unread', machine, id, true, true);
      for (const [id, status] of Object.entries(state.completions)) this.sync.capture('completion', machine, id, completionValue(status), true);
    }
    for (const [machine, notes] of Object.entries(prefs.conversationNotes || {})) for (const [id, text] of Object.entries(notes)) this.sync.capture('note', machine, id, text, true);
    for (const [machine, ids] of Object.entries(prefs.finishedThreads || {})) for (const id of ids) this.sync.capture('finished', machine, id, true, true);
    for (const [machine, threads] of Object.entries(prefs.messagePins || {})) for (const [threadId, pins] of Object.entries(threads)) for (const pin of pins) this.sync.capture('messagePin', machine, JSON.stringify([threadId, pin.itemId]), pin, true);
    if (prefs.shortcuts !== undefined) this.sync.capture('shortcuts', 'access:local', 'shortcuts', prefs.shortcuts, true);
    for (const value of this.drafts.list()) this.captureDraft(value.target, true);
    this.sync.state.seeded = true; await this.sync.saveAsync();
  }
  saveShortcutOrder(shortcuts, preferences = this.preferences) {
    if (isDeepStrictEqual(preferences.read().shortcuts, shortcuts)) return false;
    preferences.update({ shortcuts }); return true;
  }
  visiblePreferences(saved = this.preferences.read()) {
    try { this.sync.load(); } catch (error) { this.sync.failed(error); return saved; }
    // An older client may have kept workflows only in the last synced snapshot.
    if (this.shortcutState !== this.sync.state && this.shared.enabled) {
      const { entries, pending, conflicts } = this.sync.state;
      const key = stateKey('shortcuts', 'access:local', 'shortcuts');
      const value = entries[key]?.value;
      const shortcuts = Array.isArray(value) && value.map(restoredShortcut);
      if (Array.isArray(shortcuts) && shortcuts.some(item => item?.workflow) && !conflicts[key] && !pending.some(op => op.key === key)
          && !isDeepStrictEqual(saved.shortcuts, shortcuts)) {
        try {
          const legacy = shortcuts.map(({ workflow, ...simple }) => simple);
          const previous = shortcuts.map(item => {
            if (!item.workflow) return item;
            const { condition, steps, maxIterations } = item.workflow;
            return { ...item, workflow: { condition, steps, maxIterations } };
          });
          const withoutRules = shortcuts.map(item => {
            if (!item.workflow?.responseRules) return item;
            const { responseRules, ...workflow } = item.workflow;
            return { ...item, workflow };
          });
          if (isDeepStrictEqual(saved.shortcuts, legacy) || isDeepStrictEqual(saved.shortcuts, previous) || isDeepStrictEqual(saved.shortcuts, withoutRules)) {
            saved = this.preferences.update({ shortcuts }, {}, { ...saved });
          }
        } catch (error) { this.sync.log('conversation.sync.workflow-restore.failed', { error: error.message }); }
      }
      this.shortcutState = this.sync.state;
    }
    this.reconciledPinState = this.sync.state;
    const captured = this.captureMessagePinChanges(saved), repaired = this.reconcileMessagePins(saved);
    if (captured || repaired) {
      try { this.preferences.write(saved); }
      catch (error) { this.reconciledPinState = null; this.sync.log('conversation.sync.pending-pin.save-failed', { error: error.message }); }
    }
    const move = this.sync.pendingShortcutMove();
    if (!move || isDeepStrictEqual(saved.shortcuts, move.value)) return saved;
    return { ...saved, shortcuts: move.value, shortcutMoveQueued: true };
  }
  async tick({ uploadHistoryNow = false } = {}) {
    if (!this.shared.enabled) this.activeNamespace = null;
    this.sync.load();
    if (this.reconciledPinState !== this.sync.state || this.pinChangesPending && this.sync.canCapture()) this.visiblePreferences();
    if (!this.shared.enabled) {
      if (this.sync.canCapture()) this.sync.retryShortcutMove();
      return;
    }
    if (uploadHistoryNow) this.history.requestSync();
    for (const [machine, ids] of Object.entries(this.preferences.read().archivedThreads || {})) for (const id of ids) {
      const key = stateKey('thread', machine, id), pending = this.sync.state.pending.findLast(op => op.key === key);
      if (pending?.value === null || pending?.restore || !pending && this.sync.receivedEntry(key)?.value === null) continue;
      this.sync.capture('thread', machine, id, null);
    }
    if (!this.connection.ready && !this.sync.state.seeded) { this.sync.retryShortcutMove(); return; }
    if (this.connection.ready && (this.activeNamespace !== this.shared.key || this.activeMachine !== this.machine() || this.activeSession !== this.connection.session)) {
      if (this.bootstrapping) return;
      this.bootstrapping = true;
      const machine = this.machine(), session = this.connection.session, namespace = this.shared.key;
      try {
        this.nativeProjects.clear();
        if (this.connection.supports('project/list')) {
          let cursor = null;
          do {
            const result = await this.connection.call('project/list', { limit: 100, cursor });
            if (namespace !== this.shared.key || machine !== this.machine() || session !== this.connection.session) return;
            result.data.forEach(project => this.captureProject(project)); cursor = result.nextCursor;
          } while (cursor);
        }
        await this.seed();
        if (namespace !== this.shared.key || machine !== this.machine() || session !== this.connection.session) return;
        for (const id of this.pins.get(this.options())) this.sync.capture('pin', machine, id, true, true);
        await this.sync.hydrate();
        if (namespace !== this.shared.key || machine !== this.machine() || session !== this.connection.session) return;
        this.activeNamespace = namespace; this.activeMachine = machine; this.activeSession = session;
      } finally { this.bootstrapping = false; }
    }
    for (const [key, binding] of Object.entries(this.sync.state.bindings)) if (JSON.parse(key)[0] === this.machine()) this.captureProjectPath(binding.id, binding.root);
    await this.sync.tick();
    await this.history.tick();
    for (const key of Object.keys(this.sync.state.pendingTitles || {})) {
      try { await this.saveProviderTitle(key); }
      catch (error) { this.sync.log('conversation.title.retry-failed', { key, error: error.message }); }
    }
  }
  status() {
    const conflicts = this.shared.enabled ? this.sync.conflicts().map(({ key, remote, local, version, localDraftTarget }) => {
      const [kind, machine, id] = JSON.parse(key);
      const preview = value => typeof value === 'string' ? value : value?.text ?? JSON.stringify(value, null, 2);
      const conflict = { key, version, kind, local: preview(local), remote: preview(remote?.value) };
      if (kind === 'draft') {
        const [draftKind, scope, itemId] = JSON.parse(id);
        if (Array.isArray(scope)) {
          if (local === null) conflict.local = null;
          const binding = scope[0] === 'project' && this.binding(scope[1], machine);
          const target = localDraftTarget || scope[0] === 'folder' && this.drafts.folderPrompt(machine, scope[1], itemId);
          if (!localDraftTarget || binding && (binding.root !== localDraftTarget.cwd || binding.nativeId !== localDraftTarget.projectId)) conflict.detached = true;
          const workspace = binding ? { cwd: binding.root, projectId: binding.nativeId, itemId }
            : target && { cwd: target.cwd, projectId: target.projectId ?? null, itemId };
          if (scope[0] === 'folder' && this.isOldFolderDraft(machine, id, localDraftTarget)) {
            const mapped = localDraftTarget.sharedProjectId && this.binding(localDraftTarget.sharedProjectId, machine);
            conflict.previousWorkspace = mapped ? { ...workspace, projectId: mapped.nativeId } : workspace;
          } else if (workspace && this.draftIdentity({ machine, kind: draftKind, ...workspace }).id === id) conflict.workspace = workspace;
        }
      }
      return conflict;
    }) : [];
    const entries = this.shared.enabled ? this.sync.receivedEntries() : [];
    const catalogEntries = this.shared.enabled ? this.withPendingThreads(entries.filter(entry => entry.kind === 'project' || entry.kind === 'thread')) : [];
    const catalog = this.shared.enabled ? JSON.stringify(catalogEntries.map(entry => entry.revision)) : '';
    const machine = this.machine(), projects = [], groups = new Map(), manualTitles = new Map();
    for (const entry of catalogEntries) {
      if (entry.machine !== machine || !entry.value) continue;
      if (entry.kind === 'project') {
        const binding = this.binding(entry.id);
        projects.push([entry.revision, binding?.nativeId, binding?.root]);
      } else {
        if (entry.manualName) manualTitles.set(entry.id, entry.value.name);
        if (entry.titleChoices?.length && !this.sync.state.pending.some(op => op.key === entry.key && op.kind === 'threadName')) {
          conflicts.push({ key: entry.key, kind: 'thread', version: entry.revision, titles: [entry.value.name, ...entry.titleChoices] });
        }
        const project = entry.value.project;
        const id = project ? this.binding(project)?.nativeId || agentId(this.catalog('project', project)?.provider || entry.value.provider, 'project', 'sync-project:' + project) : null;
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(entry.revision);
      }
    }
    if (this.shared.enabled) for (const op of this.sync.state.pending) {
      if (op.machine === machine && op.kind === 'threadName') manualTitles.set(op.id, op.value.name);
    }
    const catalogDetails = { projects: JSON.stringify(projects), groups: [...groups].map(([id, revisions]) => [id, JSON.stringify(revisions)]) };
    const pathEntries = entries.filter(entry => entry.kind === 'projectPath' && entry.machine === machine && entry.value !== null);
    const paths = this.shared.enabled ? Object.fromEntries(Object.entries(this.sync.state.bindings).filter(([key]) => JSON.parse(key)[0] === machine).map(([, binding]) => [binding.nativeId, this.projectPaths(binding.id, pathEntries)])) : {};
    const ownership = this.history.status();
    const historyErrors = this.history.enabled ? [...this.history.errors].map(([id, failure]) => ({ id, message: failure.message })) : [];
    return { queueErrors: this.shared.enabled ? this.sync.queueErrors() : [], historyErrors, paths, enabled: this.shared.enabled, error: this.sync.error, conflicts, catalog, catalogDetails, manualTitles: [...manualTitles], historyEnabled: this.history.enabled, ownership, draftRevision: this.draftRevision };
  }
  statusUpdate(version) {
    const value = this.status(), previous = this.statusSnapshot;
    const changes = {}, fields = {};
    for (const [key, field] of Object.entries(value)) {
      fields[key] = JSON.stringify(field);
      if (!previous || previous.fields[key] !== fields[key]) changes[key] = field;
    }
    const statusVersion = Object.keys(changes).length ? randomUUID() : previous.version;
    this.statusSnapshot = { version: statusVersion, fields };
    return version && version === previous?.version ? { ...changes, statusVersion, baseVersion: version } : { ...value, statusVersion };
  }
}
module.exports = { ConversationState, completionValue };
