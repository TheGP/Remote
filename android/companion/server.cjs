const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { AgentPool, threadMetadata } = require('../../agent-pool.cjs');
const { providers, connectionKey } = require('../../providers.cjs');
const { CodexConnection, connectionOptions } = require('../../transport.cjs');
const { SharedScheduleDatabase } = require('../../shared-schedules-host.cjs');
const { SharedSchedules, sharingOptions, serverKey, writePrivate } = require('../../shared-schedules.cjs');
const { ScheduleStore, scheduleDraftSource } = require('../../scheduler.cjs');
const { normalizeShortcuts, reorderShortcuts, validateMessagePin, restoredShortcut } = require('../../preferences.cjs');
const { stateKey, encodeShortcutLimits } = require('../../sync-state.cjs');
const { SharedAgent, PhoneAgent } = require('./shared-agent.cjs');

const rpcMethods = Object.freeze([
  'thread/list', 'thread/read', 'thread/resume', 'thread/start', 'thread/revert', 'thread/turns/list', 'thread/tokenUsage/read',
  'thread/fork', 'thread/archive', 'thread/unarchive', 'thread/edit', 'queue/delete', 'queue/resume', 'queue/sendNow',
  'thread/items/read', 'thread/name/set', 'project/list', 'project/create',
  'thread/metadata/update', 'turn/start', 'turn/steer', 'turn/interrupt', 'model/list',
  'account/read', 'account/rateLimits/read', 'fs/readDirectory', 'skills/list', 'collaborationMode/list'
]);
const codexMethods = providers.codex.methods.filter(method => method !== 'account/read' && rpcMethods.includes(method));
const metadataKinds = ['thread', 'pin', 'messagePin', 'shortcuts', 'note', 'finished'];
const maxRequestBytes = 1024 * 1024;
const maxResponseBytes = 16 * 1024 * 1024;
const maxPendingRequests = 24;
const editingTtl = 20000;
const shortcutKey = stateKey('shortcuts', 'access:local', 'shortcuts');

function createAgentPool(config, shared) {
  const registry = {
    codex: {
      id: 'codex', name: 'Codex', methods: [...codexMethods, 'thread/search', 'account/rateLimitResetCredit/consume'], defaultEnabled: config.codex !== false,
      options: value => ({ ...connectionOptions(value), executablePath: config.codexPath || '' }),
      create: () => {
        const connection = new CodexConnection();
        const open = connection.connectLocalProxy.bind(connection);
        connection.connect = () => open({ localCwd: config.workspace, executablePath: config.codexPath });
        return connection;
      }
    },
  };
  for (const [id, agent] of shared) {
    const methods = providers[id].methods.filter(method =>
      method === 'account/rateLimitResetCredit/consume' || rpcMethods.includes(method) && !['thread/archive', 'thread/unarchive'].includes(method));
    registry[id] = { ...providers[id], methods, defaultEnabled: true, create: () => new PhoneAgent(agent) };
  }
  return new AgentPool(registry);
}

function connectionFactory(config, adapters = {}) {
  const shared = new Map();
  for (const id of ['claude', 'zcode']) {
    if (!config[id]) continue;
    shared.set(id, adapters[id] ?? new SharedAgent(config, id));
  }
  return Object.assign(() => createAgentPool(config, shared), {
    releaseIdle() { shared.get('zcode')?.agent.releaseIdleWorkspaces(); },
    close() { for (const agent of shared.values()) agent.close(); }
  });
}

function readConfig(file, socket) {
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const options = connectionOptions({ mode: 'ssh', host: saved.desktopHost, port: saved.desktopPort, cwd: saved.workspace, sharedServer: true });
  if (!saved.desktopHost || !saved.workspace || !path.isAbsolute(saved.database || '') || !path.isAbsolute(socket || '') ||
      [saved.codexPath, saved.claudePath, saved.zcodePath].some(value => value && !path.isAbsolute(value)) ||
      [saved.dispatchSchedules, saved.codex, saved.claude, saved.zcode].some(value => value !== undefined && typeof value !== 'boolean')) throw new Error('Invalid companion configuration.');
  if (saved.codex === false && !saved.claude && !saved.zcode) throw new Error('Turn on Codex, Claude Code or ZCode in the companion configuration.');
  const runnerFile = path.join(path.dirname(path.resolve(file)), 'runner.json');
  return { ...saved, socket, runnerFile, options, workspace: options.cwd, machine: connectionKey(options) };
}

const runnerOptions = config => sharingOptions({ ...config.options, enabled: true, folder: path.dirname(config.database) });

function recoverRunner(config) {
  if (fs.existsSync(config.socket)) throw new Error('Stop the companion service before recovering the schedule runner.');
  if (fs.existsSync(config.runnerFile)) throw new Error('The existing runner file may contain delivery receipts. Preserve it before recovering.');
  const store = new SharedScheduleDatabase(config.database);
  try {
    const device = store.getRunner(config.machine);
    if (!device) throw new Error('This profile has no registered schedule runner.');
    writePrivate(config.runnerFile, { version: 1, device, options: runnerOptions(config), tasks: [], receipts: [] });
  } finally { store.close(); }
}

function createCompanion(config, makeConnection = connectionFactory(config), log = console.error) {
  const store = new SharedScheduleDatabase(config.database);
  const registeredOwner = store.getRunner(config.machine);
  if (registeredOwner && !fs.existsSync(config.runnerFile)) {
    store.close();
    throw new Error('The schedule runner file is missing. Stop the companion and run it with --recover-runner.');
  }
  store.db.exec(`CREATE INDEX IF NOT EXISTS sync_mobile_metadata ON sync_entries(machine,kind,revision)
    WHERE kind IN ('pin','messagePin','note','finished') AND value NOT IN ('false','null')`);
  const selectPins = store.db.prepare(`SELECT * FROM sync_entries WHERE machine=?
    AND kind IN ('pin','messagePin','note','finished') AND value NOT IN ('false','null') ORDER BY kind,revision LIMIT 10001`);
  // A native archive can finish before its shared metadata is committed.
  store.db.exec(`CREATE TABLE IF NOT EXISTS mobile_archive_pending(
      machine TEXT, id TEXT, archived INTEGER NOT NULL, PRIMARY KEY(machine,id));
    CREATE TRIGGER IF NOT EXISTS block_pending_mobile_archive_v2 AFTER INSERT ON tasks
      WHEN NEW.status='pending' AND EXISTS (SELECT 1 FROM mobile_archive_pending
        WHERE machine=NEW.machine AND id=NEW.thread_id)
      BEGIN SELECT RAISE(ABORT,'Archive sync pending. Refresh the conversation before scheduling.'); END;
    DROP TRIGGER IF EXISTS block_pending_mobile_archive;`);
  const rememberArchive = store.db.prepare('INSERT INTO mobile_archive_pending VALUES(?,?,?)');
  const forgetArchive = store.db.prepare('DELETE FROM mobile_archive_pending WHERE machine=? AND id=?');
  const pendingArchives = store.db.prepare('SELECT id, archived FROM mobile_archive_pending WHERE machine=?');
  const pendingArchive = store.db.prepare('SELECT 1 FROM mobile_archive_pending WHERE machine=? AND id=?');
  const workerConnection = makeConnection();
  const registered = config.dispatchSchedules === true;
  const deliverySettings = runnerOptions(config);
  let runner;
  const bridge = {
    child: true, now: Date.now, async connect() {}, close() {},
    async call(method, params) { return store.request(method, method === 'list' ? { ...params, machine: config.machine } : params, runner.state.device).result; }
  };
  if (registered) {
    runner = new SharedSchedules({
      file: config.runnerFile, store: new ScheduleStore(null), connection: workerConnection,
      machine: () => config.machine, available: () => true, blocked: () => false,
      dispatching: new Set(), bridge, log: event => log(event)
    });
    if (runner.enabled && (runner.key !== serverKey(deliverySettings) || connectionKey({ ...runner.state.options, mode: 'ssh' }) !== config.machine)) throw new Error('Use a dedicated companion configuration folder for the new profile.');
    runner.state.options = deliverySettings;
    runner.save();
    store.registerRunner(config.machine, runner.state.device);
    workerConnection.on('notification', message => {
      if (message.method === 'turn/completed') {
        try { runner.completed(message.params); } catch { log('Could not persist schedule completion.'); }
      }
    });
  } else if (fs.existsSync(config.runnerFile)) {
    const previous = JSON.parse(fs.readFileSync(config.runnerFile, 'utf8'));
    if (serverKey(previous.options) === serverKey(deliverySettings)) {
      if (previous.receipts.length) throw new Error('Finish the server’s pending delivery receipts before disabling its scheduler.');
      store.unregisterRunner(config.machine, previous.device);
    }
  }
  function createSession(connection) {
    const owner = randomUUID(), locks = new Map();
    const callStore = (method, params) => store.request(method, params, owner).result;
    const metadata = (kind, id, value, base, options) => {
      if (!metadataKinds.includes(kind)) throw new Error('Unsupported sync operation.');
      const machine = kind === 'shortcuts' ? 'access:local' : config.machine;
      const op = { ...options, kind, machine, id, value, base, opId: randomUUID() };
      if (kind === 'shortcuts') encodeShortcutLimits(op);
      const [result] = callStore('state-push', { operations: [op] });
      if (result.conflict || options?.restore && result.current?.value === null) throw new Error('This changed on another device. Refresh before saving again.');
      return result.current;
    };
    const acquire = (threadId, archive = false) => {
      const lease = callStore('edit-lock', { machine: config.machine, threadId, archive });
      locks.set(lease.token, threadId);
      return lease.token;
    };
    const release = token => {
      if (locks.delete(token)) callStore('unlock', { token });
    };
    const releaseQuietly = token => {
      try { release(token); } catch { log('Could not release a mobile conversation lease.'); }
    };
    const requireLock = (token, threadId) => {
      if (!locks.has(token) || locks.get(token) !== threadId) throw new Error('Reopen the message editor.');
      if (!callStore('renew', { tokens: [token] }).includes(token)) {
        locks.delete(token); throw new Error('The message editor expired.');
      }
    };
    const publishArchive = (thread, archived) => {
      const id = thread.id, machine = config.machine;
      const entry = store.state.get(stateKey('thread', machine, id));
      if (archived) {
        if (entry?.value !== null) metadata('thread', id, null, 0, { archivedThread: threadMetadata(thread) });
        if (store.state.get(stateKey('pin', machine, id))?.value) metadata('pin', id, false, 0);
      } else if (entry?.value === null) {
        const saved = entry.archivedThread;
        const value = threadMetadata({ ...thread, ...saved, id }, saved?.project);
        metadata('thread', id, value, entry.revision, { restore: true });
      }
      forgetArchive.run(machine, id);
      restores.delete(id);
      archives.delete(id);
      retries.delete(id);
    };
    const reconcileArchive = (id, thread) => {
      if (thread?.id !== id || typeof thread.archived !== 'boolean' && !thread.path) throw new Error('Could not verify the previous archive change.');
      const actual = thread.archived ?? /(?:^|[\\/])archived_sessions[\\/]/.test(thread.path);
      publishArchive(thread, actual);
      return actual;
    };
    const recoverArchives = async worker => {
      await new Promise(resolve => setImmediate(resolve));
      while (connection.ready && !closed) {
        worker.id ??= nextArchive();
        const id = worker.id;
        if (!id) return;
        let token;
        try {
          if (!pendingArchive.get(config.machine, id)) continue;
          token = acquire(id, true);
          const { thread } = await connection.call('thread/read', { threadId: id, includeTurns: false }, 5000);
          requireLock(token, id);
          reconcileArchive(id, thread);
          notifyRecovery();
        } catch {
          if (token) log('Mobile archive sync will retry.');
          retryArchive(id);
        } finally {
          worker.id = null;
          if (token) releaseQuietly(token);
        }
      }
    };
    return { callStore, metadata, locks, acquire, release, releaseQuietly, requireLock, publishArchive, reconcileArchive, recoverArchives };
  }

  const sockets = new Map();
  const notificationInterval = 250;
  let notificationTimer, nextNotification = 0;
  function notifyRecovery() {
    if (closed || notificationTimer) return;
    const wait = nextNotification - Date.now();
    if (wait > 0) {
      notificationTimer = setTimeout(() => { notificationTimer = null; notifyRecovery(); }, wait);
      notificationTimer.unref();
      return;
    }
    nextNotification = Date.now() + notificationInterval;
    for (const write of sockets.values()) write?.({ notification: { method: 'conversations/synced', params: {} } });
  }

  const initialRetry = 5000;
  const maxRecoveryWorkers = 2;
  const retries = new Map(), workers = new Set();
  const restores = new Set(), archives = new Set();
  let retryTimer, retryAt = Infinity;
  function nextArchive() {
    const queue = restores.size ? restores : archives;
    const id = queue.values().next().value;
    queue.delete(id);
    return id;
  }
  function retryArchive(id) {
    const previous = retries.get(id);
    const delay = previous ? Math.min(60000, previous.delay * 2) : initialRetry;
    const at = Date.now() + delay;
    retries.set(id, { delay, at });
    deferRecovery(at);
  }
  function deferRecovery(at) {
    if (closed || at >= retryAt) return;
    clearTimeout(retryTimer);
    retryAt = at;
    retryTimer = setTimeout(() => {
      retryAt = Infinity;
      scheduleRecovery();
    }, Math.max(0, at - Date.now()));
    retryTimer.unref();
  }
  function scheduleRecovery(recoverArchives) {
    if (closed) return;
    try {
      const now = Date.now(), active = new Set(Array.from(workers, worker => worker.id));
      for (const { id, archived } of pendingArchives.all(config.machine)) {
        if (active.has(id)) continue;
        const retry = retries.get(id);
        if (retry?.at > now) deferRecovery(retry.at);
        else if (!archived && !retry) restores.add(id);
        else archives.add(id);
      }
    } catch {
      log('Mobile archive sync will retry.');
      deferRecovery(Date.now() + initialRetry);
      return;
    }
    while (workers.size < maxRecoveryWorkers && (restores.size || archives.size)) {
      const worker = { id: nextArchive() };
      workers.add(worker);
      worker.done = (async () => {
        if (recoverArchives) return recoverArchives(worker);
        worker.connection = makeConnection();
        await worker.connection.connect(config.options);
        await createSession(worker.connection).recoverArchives(worker);
      })().catch(() => {
        if (!closed) log('Mobile archive sync will retry.');
      }).finally(() => {
        worker.connection?.disconnect();
        workers.delete(worker);
        if (worker.id && !closed) retryArchive(worker.id);
        if (!workers.size && !closed) {
          // No worker remained connected to process the rest of the queue.
          while (restores.size || archives.size) retryArchive(nextArchive());
        }
      });
    }
  }

  const idleDelay = 5 * 60 * 1000;
  let lastDetached = Date.now(), idleTimer;
  let resetting = false;
  const server = net.createServer(socket => {
    sockets.set(socket, null);
    const connection = makeConnection(), pending = new Set();
    let initialized = false, buffer = '', bufferBytes = 0;
    const decoder = new StringDecoder('utf8');
    const write = message => {
      if (socket.destroyed) return;
      let json = JSON.stringify(message);
      if (Buffer.byteLength(json) > maxResponseBytes) {
        if (message.id == null) { socket.destroy(); return; }
        json = JSON.stringify({ id: message.id, error: 'Server response is too large for the mobile connection.' });
      }
      if (socket.writableLength > maxResponseBytes) { socket.destroy(); return; }
      socket.write(json + '\n');
    };
    const { callStore, metadata, locks, acquire, release, releaseQuietly, requireLock,
      publishArchive, reconcileArchive, recoverArchives } = createSession(connection);
    const task = id => {
      const saved = store.get(id);
      if (!saved || saved.machine !== config.machine) throw new Error('Schedule not found in this profile.');
      return saved;
    };
    const pins = () => selectPins.all(config.machine).map(row => store.state.entry(row));
    const preferences = (rows, shortcuts = store.state.get(shortcutKey)) => {
      if (rows.length > 10000) throw new Error('This profile has too many saved markers for mobile.');
      const messagePins = { [config.machine]: Object.create(null) };
      const notes = Object.create(null), finished = [];
      for (const { kind, id, value } of rows) {
        if (kind === 'note') notes[id] = value;
        if (kind === 'finished') finished.push(id);
        if (kind === 'messagePin' && value) {
          const [threadId] = JSON.parse(id);
          (messagePins[config.machine][threadId] ||= []).push(value);
        }
      }
      return { messagePins, conversationNotes: { [config.machine]: notes }, finishedThreads: { [config.machine]: finished }, ...(Array.isArray(shortcuts?.value) ? { shortcuts: shortcuts.value.map(restoredShortcut) } : {}), shortcutRevision: shortcuts?.revision ?? 0 };
    };
    const renew = setInterval(() => {
      if (!locks.size) return;
      try {
        const renewed = new Set(callStore('renew', { tokens: [...locks.keys()] }));
        for (const token of locks.keys()) if (!renewed.has(token)) locks.delete(token);
      } catch { log('Could not renew a mobile editing lease.'); }
    }, editingTtl);
    renew.unref();

    const dispatch = async (method, p) => {
      if (method === 'initialize') {
        if (initialized || p.protocol !== 1) throw new Error('Unsupported or repeated mobile handshake.');
        initialized = true;
        await connection.connect(config.options);
        if (p.setupCheck !== true && !socket.destroyed) {
          sockets.set(socket, write);
          scheduleRecovery(recoverArchives);
        }
        const agents = connection.listProviders?.().filter(agent => agent.enabled) ?? [{ id: 'codex', name: 'Codex', enabled: true, available: true, connected: true, methods: codexMethods }];
        const { host, port, cwd } = config.options;
        return { protocol: 1, mode: 'ssh', sharedServer: true, host, port, cwd, machine: config.machine, agents,
          serverScheduling: registered, recurringSchedules: registered, usageReset: true, sharedMarkers: true, seedMarkers: true, scheduleRunNow: true, scheduleDraftMatching: true, ...(p.setupCheck === true && { pid: process.pid }) };
      }
      if (!initialized || !connection.ready) throw new Error('Connect to the server first.');
      if (method === 'rpc') {
        if (!rpcMethods.includes(p.method) || !p.params || typeof p.params !== 'object' || Array.isArray(p.params)) throw new Error('Unsupported mobile agent operation.');
        const context = typeof p.provider === 'string' ? { provider: p.provider } : {};
        if (p.method === 'thread/list' && typeof p.params.searchTerm === 'string' && Number.isSafeInteger(p.searchPreview)) {
          return connection.call(p.method, p.params, undefined, { ...context, onSearchTitles: threads => write({ notification: { method: 'thread/search/titles', params: { searchPreview: p.searchPreview, threads } } }) });
        }
        if (p.method === 'thread/revert' || p.method === 'thread/edit' || p.method === 'turn/start' && p.editToken) {
          requireLock(p.editToken, p.params.threadId);
          return connection.call(p.method, p.params, undefined, context);
        }
        if (p.method === 'thread/list' && p.params.archived) {
          if ((p.params.provider || p.provider || 'codex') !== 'codex') return { data: [], nextCursor: null };
          return connection.call('thread/list', { provider: 'codex', archived: true, cursor: p.params.cursor, limit: 100, modelProviders: [] });
        }
        if (!['turn/start', 'thread/archive', 'thread/unarchive', 'thread/fork'].includes(p.method)) return connection.call(p.method, p.params, undefined, context);
        const { threadId } = p.params;
        if (typeof threadId !== 'string' || !threadId || threadId.length > 200) throw new Error('Invalid conversation ID.');
        if (p.method !== 'turn/start' && threadId.startsWith('agent:')) throw new Error('Only Codex supports this mobile operation.');
        const token = acquire(threadId, p.method === 'thread/archive');
        let archivePending = false;
        try {
          if (p.method === 'turn/start') return await connection.call(p.method, p.params, undefined, context);
          if (p.method === 'thread/fork') {
            const { approvalPolicy, sandbox } = p.params;
            return await connection.call(p.method, { threadId, approvalPolicy, sandbox, serviceTier: null, excludeTurns: true, deferGoalContinuation: true });
          }
          const archived = p.method === 'thread/archive';
          const pending = pendingArchive.get(config.machine, threadId);
          const read = (archived || pending) && await connection.call('thread/read', { threadId, includeTurns: false });
          let thread = read?.thread;
          if (read) requireLock(token, threadId);
          if (pending && reconcileArchive(threadId, thread) === archived) return {};
          if (archived) {
            if (thread?.id !== threadId || thread.status?.type === 'active' || read.queuedMessageCount) throw new Error('Finish active or queued work before archiving.');
            if (store.db.prepare(`SELECT 1 FROM tasks WHERE machine=? AND thread_id=?
              AND (status IN ('pending','claimed','sending','unconfirmed') OR json_extract(summary,'$.active')=1)`).get(config.machine, threadId)) {
              throw new Error('Cancel or check scheduled messages before archiving this chat.');
            }
          }
          rememberArchive.run(config.machine, threadId, Number(archived));
          archivePending = true;
          const result = await connection.call(p.method, { threadId });
          if (!archived) thread = result.thread;
          if (thread?.id !== threadId) throw new Error('Could not verify the restored conversation.');
          try {
            requireLock(token, threadId);
            publishArchive(thread, archived);
            archivePending = false;
          } catch { return { syncPending: true }; }
          return {};
        } finally {
          releaseQuietly(token);
          if (archivePending) deferRecovery(Date.now() + initialRetry);
        }
      }
      if (method === 'usageReset') {
        if (p.machine !== config.machine || p.confirmed !== true || typeof p.creditId !== 'string' || !p.creditId) throw new Error('Confirm the reset for this server first.');
        const provider = p.provider ?? 'codex';
        if (provider !== 'codex' && provider !== 'zcode') throw new Error('Unsupported usage reset.');
        const model = provider === 'zcode' ? { model: p.model } : {};
        if (resetting) return 'notSubmitted';
        resetting = true;
        try {
          const { rateLimitResetCredits: summary } = await connection.call('account/rateLimits/read', { ...model, excludeResetCreditDetails: false }, undefined, { provider });
          const credit = summary?.credits?.find(item => item.id === p.creditId && item.status === 'available');
          if (!credit || !(summary.availableCount > 0) || credit.expiresAt != null && !(credit.expiresAt > Date.now() / 1000)) return 'noCredit';
          if (socket.destroyed) return 'notSubmitted';
          const result = await connection.call('account/rateLimitResetCredit/consume', { ...model, creditId: credit.id, idempotencyKey: provider === 'zcode' ? credit.id : randomUUID() }, undefined, { provider });
          return result.outcome;
        } finally { resetting = false; }
      }
      if (method === 'respond') { await connection.respond(p.id, p.result); return null; }
      if (method === 'seedMarkers') {
        if (p.machine !== config.machine || !Array.isArray(p.markers) || !p.markers.length || p.markers.length > 50) throw new Error('Invalid mobile markers.');
        const operations = p.markers.map(({ kind, id, value }) => {
          if (typeof id !== 'string' || id.length > 200 || !(kind === 'note' && typeof value === 'string' || kind === 'finished' && value === true)) throw new Error('Invalid mobile marker.');
          return { kind, id, value, machine: config.machine, base: 0, seed: true, opId: randomUUID() };
        });
        callStore('state-push', { operations });
        return null;
      }
      if (method === 'metadata') {
        scheduleRecovery(recoverArchives);
        const rows = pins();
        return { preferences: preferences(rows), pins: rows.filter(row => row.kind === 'pin' && row.value).map(row => row.id) };
      }
      if (method === 'setPin') {
        if (typeof p.threadId !== 'string' || !p.threadId || p.threadId.length > 200 || typeof p.pinned !== 'boolean') throw new Error('Invalid conversation pin.');
        metadata('pin', p.threadId, p.pinned, 0);
        return pins().filter(row => row.kind === 'pin').map(row => row.id);
      }
      if (method === 'savePreferences') {
        const patch = p.patch;
        if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).length !== 1) throw new Error('Save one mobile preference at a time.');
        if (patch.conversationNote || patch.finishedThread) {
          const { machine, threadId, expected, text, finished } = patch.conversationNote || patch.finishedThread;
          if (machine !== config.machine || typeof threadId !== 'string' || !threadId || threadId.length > 200) throw new Error('Invalid mobile conversation.');
          if (patch.conversationNote) {
            const previous = store.state.get(stateKey('note', machine, threadId));
            if ((previous?.value || '') !== expected) throw new Error('This note changed on another device. Reopen it before saving.');
            if (typeof text !== 'string' || text.length > 4000) throw new Error('Invalid note.');
            metadata('note', threadId, text.trim() || null, previous?.revision ?? 0);
          } else {
            if (typeof finished !== 'boolean') throw new Error('Invalid completion status.');
            metadata('finished', threadId, finished, 0);
          }
        } else if (patch.messagePin) {
          const { threadId, itemId, turnId, preview, pinned } = patch.messagePin;
          validateMessagePin({ machine: config.machine, threadId, itemId, turnId, preview, pinned });
          const existing = preferences(pins()).messagePins[config.machine][threadId] || [];
          if (pinned && existing.length >= 50 && !existing.some(pin => pin.itemId === itemId)) throw new Error('Pin up to 50 messages per conversation.');
          metadata('messagePin', JSON.stringify([threadId, itemId]), pinned ? { itemId, turnId, preview, pinId: randomUUID() } : null, 0);
        } else if (Object.hasOwn(patch, 'shortcuts')) {
          metadata('shortcuts', 'shortcuts', normalizeShortcuts(patch.shortcuts), p.base);
        } else if (Object.hasOwn(patch, 'shortcutMove')) {
          const current = store.state.get(shortcutKey);
          const shortcuts = current?.value?.map(restoredShortcut) ?? [];
          const reordered = reorderShortcuts(shortcuts, patch.shortcutMove);
          if (reordered !== shortcuts) metadata('shortcuts', 'shortcuts', reordered, current.revision);
        } else throw new Error('Unsupported shared mobile preference.');
        return preferences(pins());
      }
      if (method === 'schedules') {
        const result = callStore('list', { machine: config.machine, after: p.after, revision: p.revision });
        const markShared = task => ({ ...task, shared: true });
        if (Array.isArray(result)) return result.map(markShared);
        return result.unchanged ? result : { ...result, tasks: result.tasks.map(markShared) };
      }
      if (method === 'scheduleIdentity') {
        const sourceId = scheduleDraftSource({ machine: config.machine, draftId: p.draftId });
        if (!sourceId || typeof p.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(p.id)) throw new Error('Invalid schedule draft identity.');
        const saved = store.get(p.id);
        if (!saved || saved.machine !== config.machine || saved.threadId !== p.threadId) return null;
        if (saved.message?.draftId) return { matches: saved.message.draftId === p.draftId };
        if (typeof saved.sourceId !== 'string' || !saved.sourceId.startsWith('draft:')) return null;
        return { matches: saved.sourceId === sourceId || saved.sourceId === `draft:${JSON.stringify([config.machine, null, p.draftId])}` };
      }
      if (method === 'scheduleCreate') {
        if (!registered || p.message?.machine !== config.machine || !/^[0-9a-f-]{36}$/i.test(p.id ?? '')) throw new Error('Server scheduling is unavailable or the message belongs to another profile.');
        const { thread } = await connection.call('thread/read', { threadId: p.message.thread?.id, includeTurns: false });
        if (thread?.id !== p.message.thread?.id || thread?.cwd !== p.message.thread?.cwd) throw new Error('Reload the conversation before scheduling.');
        return callStore('create', { message: p.message, hours: p.hours, id: p.id });
      }
      if (method === 'editLock') return p.token ? (release(p.token), null) : acquire(p.threadId);
      if (method === 'scheduleGet' || method === 'scheduleEdit') {
        const saved = task(p.id);
        requireLock(p.token, saved.threadId);
        return callStore(method === 'scheduleGet' ? 'get' : 'edit', { id: p.id, token: p.token, patch: p.patch });
      }
      if (method === 'scheduleCancel' || method === 'scheduleDismiss') {
        task(p.id);
        return callStore(method === 'scheduleCancel' ? 'cancel' : 'dismiss', { id: p.id });
      }
      if (method === 'scheduleRunNow') {
        callStore('run-now', { id: p.id, machine: config.machine, expectedRun: p.expectedRun });
        runner?.retry.delete(p.id);
        void tick();
        return null;
      }
      throw new Error('Unsupported mobile operation.');
    };

    connection.on('notification', notification => {
      write({ notification });
      if (notification.method === 'connection/closed') socket.end();
    });
    socket.on('data', chunk => {
      bufferBytes += chunk.length;
      buffer += decoder.write(chunk);
      for (let newline; (newline = buffer.indexOf('\n')) !== -1;) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const lineBytes = Buffer.byteLength(line);
        if (lineBytes > maxRequestBytes) { socket.destroy(); return; }
        bufferBytes -= lineBytes + 1;
        let request;
        try { request = JSON.parse(line); } catch { socket.destroy(); return; }
        const { id, method, params = {} } = request || {};
        if (!Number.isSafeInteger(id) || id <= 0 || pending.has(id) || typeof method !== 'string' ||
            !params || typeof params !== 'object' || Array.isArray(params)) { socket.destroy(); return; }
        if (pending.size >= maxPendingRequests) { write({ id, error: 'Server busy. Retry this request.', requestNotSent: true }); continue; }
        pending.add(id);
        dispatch(method, params).then(result => write({ id, result }), error => write({ id, error: error.message, ...(method === 'scheduleCreate' && { requestNotSent: true }) })).finally(() => pending.delete(id));
      }
      if (bufferBytes > maxRequestBytes) socket.destroy();
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      sockets.delete(socket);
      if (!sockets.size) lastDetached = Date.now();
      clearInterval(renew);
      connection.disconnect();
      for (const token of locks.keys()) releaseQuietly(token);
    });
  });
  server.maxConnections = 8;
  let ticking, timer, closed = false;
  function tick() {
    if (!runner || closed || ticking) return ticking;
    ticking = (async () => {
      if (!workerConnection.ready) await workerConnection.connect(config.options);
      if (!closed) await runner.tick();
    })().catch(() => log('The shared Codex schedule worker will retry.')).finally(() => { ticking = null; });
    return ticking;
  }
  return {
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.socket, () => { server.removeListener('error', reject); resolve(); });
      });
      fs.chmodSync(config.socket, 0o600);
      if (config.zcode) {
        idleTimer = setInterval(() => {
          if (!sockets.size && !workers.size && !ticking && Date.now() - lastDetached >= idleDelay) makeConnection.releaseIdle?.();
        }, idleDelay);
        idleTimer.unref();
      }
      if (runner) { timer = setInterval(tick, 15000); tick(); }
      scheduleRecovery();
    },
    async close() {
      closed = true;
      clearInterval(timer);
      clearInterval(idleTimer);
      clearTimeout(retryTimer);
      clearTimeout(notificationTimer);
      for (const socket of sockets.keys()) socket.destroy();
      await new Promise(resolve => server.close(resolve));
      workerConnection.disconnect();
      for (const worker of workers) worker.connection?.disconnect();
      await Promise.all([ticking, ...Array.from(workers, worker => worker.done)]);
      makeConnection.close?.();
      runner?.close();
      store.close();
    },
    tick
  };
}

if (require.main === module) {
  process.umask(0o077);
  const [first, second, third] = process.argv.slice(2);
  if (first === '--recover-runner') {
    recoverRunner(readConfig(second, third));
  } else {
    const companion = createCompanion(readConfig(first, second));
    companion.start().catch(error => { console.error(error.message); process.exitCode = 1; });
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => companion.close());
  }
}

module.exports = { createCompanion, readConfig, recoverRunner, connectionFactory };
