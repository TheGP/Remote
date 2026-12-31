const { app, BrowserWindow, ipcMain, Menu, dialog, safeStorage, shell, clipboard, powerMonitor, powerSaveBlocker } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { pathToFileURL } = require('node:url');
const { connectionKey, rendererMethods } = require('./providers.cjs');
const { AgentPool, agentId, agentTarget, poolOptions: connectionOptions } = require('./agent-pool.cjs');
const { PinStore } = require('./pins.cjs');
const { QueueStore } = require('./queues.cjs');
const { PreferencesStore, shortcutFile, parseShortcutFile } = require('./preferences.cjs');
const { AppLogo } = require('./app-logo.cjs');
const { readImage } = require('./images.cjs');
const { openWebLink, openFileLink, parseFileLink } = require('./links.cjs');
const { mapProjectPath } = require('./path-mapping.js');
const { generateTitle, workflowVerdict, titleKey, readThreadForTitle } = require('./titles.cjs');
const { ScheduleStore, Scheduler } = require('./scheduler.cjs');
const { SharedSchedules, serverKey } = require('./shared-schedules.cjs');
const { ConversationState, completionValue } = require('./conversation-state.cjs');
const { DiagnosticLog, TurnDiagnostics } = require('./diagnostics.cjs');
const { DraftStore, registerDraftIpc } = require('./drafts.cjs');
const { AgentWakeLock } = require('./wake-lock.cjs');
const { createUsageResets } = require('./usage-resets.cjs');
const { saveShortcuts } = require('./shortcut-mcp.cjs');
const { createConversationMcp } = require('./conversation-mcp.cjs');
const { ensureAndroidCompanion } = require('./android-companion.cjs');

const { MachineProfiles } = require('./machine-profiles.cjs');
const page = pathToFileURL(path.join(__dirname, 'index.html')).href;
const methods = new Set(rendererMethods);
let window;
const smoke = process.argv.includes('--smoke-test');
const localSmoke = smoke && process.argv.includes('--local');
// Keep the existing profile, single-instance lock and OS credential store across the rename.
const profile = smoke ? path.join(app.getPath('temp'), localSmoke ? 'remote-codex-local-smoke' : 'remote-codex-smoke')
  : path.join(app.getPath('appData'), 'Remote Codex');
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setName('Remote Codex');
if (!app.requestSingleInstanceLock()) app.exit(0);
app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); } });

function checkSender(event) {
  if (event.sender !== window?.webContents || event.senderFrame?.url !== page) throw new Error('Untrusted caller.');
}

const sessions = new Map();
const machineErrors = new Map();
const reservations = new Map();
let profiles;
function machineList() {
  return profiles.list().map(entry => ({
    ...entry, label: sessions.get(entry.id)?.label() || profiles.key(entry.id)?.replace(/^access:/, '') || 'Unavailable',
    ...(machineErrors.has(entry.id) && { error: machineErrors.get(entry.id) })
  }));
}
function reserveMachine(id, options) {
  profiles.assertUnique(id, options);
  const key = connectionKey(options);
  if (reservations.has(key) || [...reservations.values()].includes(id)) throw new Error('This machine is already connecting.');
  reservations.set(key, id);
  return () => reservations.delete(key);
}

async function prepareTransfer(id, key) {
  const transfer = await profiles.transferFiles(id, key);
  if (!transfer) return;
  const { owner } = transfer;
  const read = async (profileId, file) => {
    if (!profileId) return;
    try { return JSON.parse(await fs.promises.readFile(path.join(profiles.directory(profileId), file), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  };
  const source = sessions.get(owner);
  const shared = source?.shared.state ?? await read(owner, 'shared-schedules.json');
  const local = source?.schedules ?? await read(owner, 'schedules.json');
  const pending = task => (task.machine || 'access:local') === key &&
    (task.active || ['pending', 'claimed', 'sending', 'unconfirmed'].includes(task.status));
  const uploading = local?.tasks.some(task => task.sharedTo && !task.sharedImported && pending(task));
  if (!uploading && !shared?.tasks.some(pending)) return transfer;
  const target = sessions.get(id)?.shared.state ?? await read(id, 'shared-schedules.json');
  if (!uploading && target?.options.enabled && serverKey(target.options) === shared.server) return transfer;
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning', buttons: ['Cancel', 'Continue'], defaultId: 0, cancelId: 0,
    message: 'Shared schedules will stay on the previous profile.',
    detail: uploading ? 'Some scheduled messages have not finished syncing. Let them sync before moving this machine to avoid missing a delivery.'
      : 'To run these messages here, enable Sync in Settings using the same server and folder as the previous profile.'
  });
  if (response !== 1) throw new Error('Machine change cancelled. Shared schedules were left in place.');
  return transfer;
}

function createMachine(id, transfer) {
  const directory = profiles.directory(id);
  const connection = new AgentPool();
  const channel = name => id === 'primary' ? name : id + ':' + name;
  const cleanup = [], rollback = [];
  const scoped = {
    onFailure: dispose => rollback.push(dispose),
    handle(name, handler) {
      ipcMain.handle(channel(name), handler);
      cleanup.push(() => ipcMain.removeHandler(channel(name)));
    },
    on(name, listener) {
      ipcMain.on(channel(name), listener);
      cleanup.push(() => ipcMain.removeListener(channel(name), listener));
    }
  };
  const unregister = () => cleanup.forEach(remove => remove());
  try {
    return machineSession(id, directory, connection, channel, scoped, unregister, transfer);
  } catch (error) {
    unregister();
    for (const dispose of rollback.reverse()) dispose();
    throw error;
  }
}

function machineSession(profileId, directory, connection, channel, ipcMain, unregister, initialTransfer) {
  let settings;
  let settingsError = null;
  const manualNames = new Set();
  let titleQueue = Promise.resolve();
  const agents = new Map();
  connection.on('connection', ({ provider, connection: driver }) => {
    const wakeLock = new AgentWakeLock(powerSaveBlocker, driver, working => driver.emit('diagnostic', { event: 'power.keep-awake', details: { working } }));
    agents.set(provider, { wakeLock, diagnostics: new TurnDiagnostics(driver) });
    driver.on('rpc', event => {
      const threadId = event.threadId || event.result?.reviewThreadId, turn = event.result?.turn;
      if (event.phase === 'started' && event.method === 'turn/start' && scheduler.dispatching.size) {
        const id = connection.threadIdentity(provider, threadId);
        if (scheduler.dispatching.has(id)) forgetStart(id);
      }
      if (event.phase === 'finished' && turn?.status === 'inProgress' && threadId && wakeLock.active.get(threadId) === turn.id) rememberRun(connection.machine, provider, connection.threadIdentity(provider, threadId), agentId(provider, 'turn', turn.id));
    });
  });
  const logs = path.join(directory, 'logs');
  const diagnostic = new DiagnosticLog(logs);
  const pinLog = new DiagnosticLog(path.join(logs, 'pins'), { maxBytes: 1024 * 1024, preserveMachineKey: true });
  diagnostic.write('app.started', { version: app.getVersion() });
  connection.on('diagnostic', entry => diagnostic.write(entry.event, entry.details));
  const diagnosticTimer = setInterval(() => { for (const agent of agents.values()) agent.diagnostics.check(); }, 15000); diagnosticTimer.unref();
  ipcMain.onFailure(() => clearInterval(diagnosticTimer));
  ipcMain.on('diagnostic', (event, name, details) => {
    try { checkSender(event); diagnostic.write('renderer.' + name, details); }
    catch (error) { diagnostic.write('renderer.log.rejected', { error: error.message }); }
  });
  const settingsFile = path.join(directory, 'connection.json');
  settings = connectionOptions({ mode: 'local' }, connection.registry);
  try { settings = connectionOptions(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), connection.registry); } catch (error) {
    if (error.code !== 'ENOENT' || profileId !== 'primary') {
      settingsError = `Saved connection settings could not be loaded: ${error.message}`;
      diagnostic.write('settings.load.failed', { error: error.message });
    }
  }
  if (smoke) settings = connectionOptions({ mode: localSmoke ? 'local' : 'ssh' }, connection.registry);
  const pins = new PinStore(path.join(directory, 'pins.json'), pinLog);
  const queues = new QueueStore(path.join(directory, 'queues'));
  const drafts = new DraftStore(path.join(directory, 'drafts'));
  const preferences = new PreferencesStore(path.join(directory, 'preferences.json'));
  function rememberRun(machine, provider, threadId, turnId) {
    const options = connection.launchOptions.find(option => option.provider === provider);
    if (provider === 'codex' && options?.mode === 'ssh' && options.sharedServer) return;
    try { preferences.recordRun(machine, threadId, turnId, provider); }
    catch (error) { diagnostic.write('runs.save.failed', { provider, threadId, error: error.message }); }
  }
  const schedules = new ScheduleStore(path.join(directory, 'schedules.json'));
  const editLocks = new Map();
  ipcMain.handle('edit-lock', (event, threadId, token) => {
    checkSender(event);
    if (typeof threadId !== 'string' || !threadId || threadId.length > 200) throw new Error('Invalid conversation.');
    if (token) {
      if (editLocks.get(threadId) === token) { editLocks.delete(threadId); if (shared.enabled) return shared.unlock(token); }
      return;
    }
    if (!connection.ready) throw new Error('Connect to a coding agent first.');
    if (editLocks.has(threadId) || scheduler.dispatching.has(threadId)) throw new Error('This conversation is busy; try editing after the task finishes.');
    if (!shared.enabled) { const lock = randomUUID(); editLocks.set(threadId, lock); return lock; }
    const session = connection.session, machine = scheduleMachine();
    // Reserve locally before waiting on SSH, so a second editor cannot enter during the request.
    const reservation = randomUUID(); editLocks.set(threadId, reservation);
    return shared.lock(threadId).then(async lock => {
      if (connection.session !== session || scheduleMachine() !== machine || editLocks.get(threadId) !== reservation) {
        if (shared.enabled) await shared.unlock(lock);
        throw new Error('The conversation connection changed. Reopen the editor.');
      }
      editLocks.set(threadId, lock); return lock;
    }).catch(error => { if (editLocks.get(threadId) === reservation) editLocks.delete(threadId); throw error; });
  });
  const schedulesChanged = () => { if (window && !window.isDestroyed()) window.webContents.send(channel('notification'), { method: 'scheduler/updated', params: {} }); };
  const scheduleMachine = () => connectionKey(settings);
  let companionSetup;
  const publicSettings = () => ({
    ...settings, machineProfiles: machineList(), machine: scheduleMachine(), agents: connection.listProviders(settings), settingsError,
    androidCompanionIssue: settings.mode === 'ssh' && settings.sharedServer && companionSetup?.server === serverKey(settings) ? companionSetup.issue : ''
  });
  const importEndpoint = (next, transfer) => profiles.importEndpoint(profileId, next, preferences, schedules, sessions, transfer, conversations);
  const saveSettings = (next, transfer) => {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile + '.tmp', JSON.stringify(next, null, 2), { mode: 0o600 });
    const rollback = connectionKey(next) !== scheduleMachine() && importEndpoint(next, transfer);
    try { fs.renameSync(settingsFile + '.tmp', settingsFile); }
    catch (error) { if (rollback) rollback(); throw error; }
    settings = next; settingsError = null;
  };
  const scheduler = new Scheduler({
    store: schedules, connection, available: () => Boolean(window) && !pausing && !quitting, machine: scheduleMachine,
    blocked: threadId => editLocks.has(threadId) || queues.hasMessages(scheduleMachine() + ':' + threadId),
    changed: schedulesChanged
  });
  const shared = new SharedSchedules({
    file: path.join(directory, 'shared-schedules.json'), store: schedules, connection,
    available: scheduler.available, machine: scheduleMachine, blocked: scheduler.blocked,
    dispatching: scheduler.dispatching, changed: schedulesChanged, log: (event, details) => diagnostic.write(event, details)
  });
  ipcMain.onFailure(() => shared.close());
  function setupAndroidCompanion(options) {
    if (smoke || options.mode !== 'ssh' || !options.sharedServer) return;
    const codex = connection.describe('codex', options);
    if (!codex.enabled || !codex.connected) return;
    const server = serverKey(options), sharing = shared.settings();
    const key = JSON.stringify([server, options.key, options.cwd, sharing.enabled, serverKey(sharing)]);
    if (companionSetup?.pending && companionSetup.key === key) return;
    const setup = companionSetup = { server, key, pending: true, issue: companionSetup?.key === key ? companionSetup.issue : '' };
    ensureAndroidCompanion(options, sharing).then(result => {
      diagnostic.write('android.companion.setup', result);
      if (result.status === 'unsupported') setup.issue = 'Automatic setup requires Linux with systemd.';
      else setup.issue = [
        result.bootEnabled === false && `No persistent startup link to the default systemd target was found. To add one, run systemctl --user add-wants -- default.target '${result.service}' on the server.`,
        result.linger === false && 'Enable systemd lingering for the server’s SSH account so the companion starts at boot and keeps running after logout.'
      ].filter(Boolean).join(' ');
    }).catch(error => {
      diagnostic.write('android.companion.setup.failed', { error: error.message });
      setup.issue = error.message;
    }).finally(() => {
      setup.pending = false;
      if (companionSetup === setup && window && !window.isDestroyed()) {
        window.webContents.send(channel('notification'), { method: 'android/companion/status' });
      }
    });
  }
  const conversationsChanged = () => {
    if (window && !window.isDestroyed()) window.webContents.send(channel('notification'), { method: 'conversations/synced', params: {} });
  };
  const conversations = new ConversationState({
    directory: path.join(directory, 'conversation-sync'), shared, pins, drafts, preferences,
    machine: scheduleMachine, options: () => settings, connection, changed: conversationsChanged,
    log: (event, details) => diagnostic.write(event, details)
  });
  ipcMain.onFailure(() => { conversations.history.close(); conversations.sync.close(); });
  if (!settingsError && !smoke) {
    if (profileId !== 'primary') profiles.assertUnique(profileId, settings);
    const rollback = importEndpoint(settings, initialTransfer);
    if (rollback) ipcMain.onFailure(rollback);
  }
  try { if (preferences.readDisk().messagePinOverflow) conversations.visiblePreferences(); }
  catch (error) { diagnostic.write('conversation.preferences.recovery.failed', { error: error.message }); }
  const startingRuns = new Map(), restartable = new Map();
  function ownsTurn(candidate, turn) {
    if (candidate.provider !== 'zcode') return true;
    if (candidate.settings.sourceCommandId !== turn.sourceCommandId) return false;
    const header = candidate.pendingHeader;
    return header?.id !== turn.id || (header.historyEpoch === turn.historyEpoch &&
      (!header.sourceCommandId || header.sourceCommandId === turn.sourceCommandId));
  }
  function confirmRun(threadId, candidate, turn) {
    if (startingRuns.get(threadId) === candidate) {
      startingRuns.delete(threadId);
      candidate.turnId = turn.id;
      restartable.set(threadId, candidate);
    }
    if (candidate.turnId !== turn.id) return;
    if (turn.sourceCommandId) candidate.settings.sourceCommandId = turn.sourceCommandId;
    if (turn.historyEpoch) candidate.settings.historyEpoch = turn.historyEpoch;
    if (pausing && (restartable.get(threadId) === candidate || pausing.pending.get(threadId) === turn.id)) pausing.pause([[threadId, candidate]]);
  }
  function forgetStart(threadId) {
    if (startingRuns.delete(threadId)) pausing?.check();
  }
  let pausing = null, quitting = false;
  let interruptedRuns = [], historySyncMinutes;
  try {
    interruptedRuns = preferences.recoverInterruptedRuns();
    historySyncMinutes = preferences.read().historySyncMinutes;
  } catch (error) { diagnostic.write('runs.recovery.failed', { error: error.message }); }
  for (const run of interruptedRuns) {
    try { conversations.sync.capture('completion', run.machine, run.threadId, completionValue('interrupted', run.turnId)); }
    catch (error) { conversations.sync.failed(error); }
  }
  conversations.historyBlocked = id => editLocks.has(id) || scheduler.dispatching.has(id);
  conversations.history.background = true;
  conversations.history.setSyncInterval(historySyncMinutes ?? 10);
  shared.resolveTask = task => conversations.scheduledTask(task);
  shared.hasVerifiedHistory = id => conversations.history.enabled && !id.startsWith('agent:') && conversations.history.canRun(id);
  shared.beforeSend = id => conversations.history.begin(id);
  shared.afterSend = (id, reservation, result) => conversations.history.started(id, reservation, result);
  shared.uncertainSend = (id, reservation) => conversations.history.uncertain(id, reservation);
  shared.cancelSend = (id, reservation) => conversations.history.end(id, reservation);
  const retryDraftCaptures = registerDraftIpc(ipcMain, drafts, checkSender, error => diagnostic.write('draft.failed', { error: error.message }),
    (target, stale) => conversations.captureDraft(target, false, stale), () => shared.key, () => conversations.sync.canCapture(),
    target => conversations.promptReserved(target));
  ipcMain.handle('edit-drafts', (event, threadId) => {
    checkSender(event);
    if (typeof threadId !== 'string' || !threadId || threadId.length > 200) throw new Error('Invalid conversation.');
    const machine = scheduleMachine();
    return drafts.list()
      .filter(draft => draft.target.kind === 'edit-message' && draft.target.machine === machine && draft.target.threadId === threadId)
      .map(({ text, updatedAt }) => ({ text, updatedAt }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  });
  const releaseEditors = provider => {
    for (const [threadId, token] of editLocks) if (!provider || agentTarget(threadId, 'thread').provider === provider) {
      editLocks.delete(threadId);
      if (shared.enabled) shared.unlock(token).catch(error => diagnostic.write('schedule.unlock.failed', { error: error.message }));
    }
  };
  const tickSchedules = () => pausing || quitting ? Promise.resolve() : Promise.all([shared.enabled ? shared.tick() : scheduler.tick(), conversations.tick().catch(error => conversations.sync.failed(error))]).catch(error => {
    console.error('Scheduled task error:', error.message);
    if (window && !window.isDestroyed()) window.webContents.send(channel('notification'), { method: 'error', params: { message: `Scheduled task error: ${error.message}` } });
  });
  const recoverAgents = () => {
    if (!connection.ready) return;
    connection.recover().then(({ reconnected }) => {
      if (reconnected.includes('codex')) setupAndroidCompanion(settings);
    }).catch(error => diagnostic.write('provider.recovery.failed', { error: error.message }));
  };
  const resets = createUsageResets(connection, checkSender, options => dialog.showMessageBox(window, options), preferences);
  const checkZCodeReset = (account, model) => {
    if (pausing || quitting) return;
    const session = connection.session;
    resets.check(account, model).then(outcome => {
      if (outcome !== 'reset' || connection.session !== session) return;
      diagnostic.write('zcode.auto-reset', { window: '5h' });
      if (window && !window.isDestroyed()) window.webContents.send(channel('notification'), { method: 'account/updated', provider: 'zcode', params: {} });
    }).catch(error => diagnostic.write('zcode.auto-reset.failed', { error: error.message }));
  };
  const scheduleTimer = setInterval(() => { if (!pausing && !quitting) retryDraftCaptures(); tickSchedules(); recoverAgents(); checkZCodeReset(); }, 15000); scheduleTimer.unref();
  ipcMain.onFailure(() => clearInterval(scheduleTimer));
  // Only a deliberate exit can authorize a continuation. Crash recovery remains manual.
  function pauseForExit(event) {
    if (pausing) { event.preventDefault(); return true; }
    if ((!restartable.size && !startingRuns.size) || settings.mode !== 'local' || !connection.ready) return false;
    event.preventDefault();
    const pending = new Map(), waiting = new Set(), stopReplies = new Set();
    const finish = () => {
      if (pausing?.pending !== pending) return;
      clearTimeout(timer);
      startingRuns.clear();
      restartable.clear();
      pausing = null;
      if (quitting) app.quit(); else window?.close();
    };
    const check = () => {
      if (!waiting.size && !stopReplies.size && !startingRuns.size) setImmediate(finish);
    };
    const revoke = (threadId, run) => {
      if (pending.get(threadId) !== run.turnId) return;
      if (restartable.get(threadId) === run) restartable.delete(threadId);
      pending.delete(threadId);
      waiting.delete(threadId);
      stopReplies.delete(threadId);
      try {
        const saved = preferences.read(), active = saved.activeRuns?.[scheduleMachine()]?.[threadId];
        if (active?.turnId === run.turnId && active.continuation?.sourceCommandId === run.settings.sourceCommandId) {
          delete active.continuation;
          preferences.write(saved);
        }
      } catch (error) { diagnostic.write('runs.pause.failed', { threadId, error: error.message }); }
      check();
    };
    const pause = runs => {
      const stops = [];
      try {
        const saved = preferences.read();
        let changed = false;
        for (const [threadId, candidate] of runs) {
          const run = saved.activeRuns?.[scheduleMachine()]?.[threadId];
          if (!run || run.turnId !== candidate.turnId || run.provider !== candidate.provider) continue;
          const requested = pending.get(threadId) === run.turnId;
          if (requested && isDeepStrictEqual(run.continuation, candidate.settings)) continue;
          run.continuation = candidate.settings;
          changed = true;
          if (!requested) stops.push([threadId, candidate]);
        }
        if (changed) preferences.write(saved);
      } catch (error) {
        diagnostic.write('runs.pause.failed', { error: error.message });
        check();
        return;
      }
      for (const [threadId, candidate] of stops) {
        pending.set(threadId, candidate.turnId);
        waiting.add(threadId);
        // ZCode can report interruption before it tells us our stop was refused.
        if (candidate.provider === 'zcode') stopReplies.add(threadId);
      }
      for (const [threadId, candidate] of stops) {
        const params = { threadId, turnId: candidate.turnId };
        if (candidate.provider === 'zcode') params.expectedRun = {
          commandId: candidate.settings.sourceCommandId,
          historyEpoch: candidate.settings.historyEpoch
        };
        connection.call('turn/interrupt', params).then(result => {
          if (result?.skipped && stopReplies.has(threadId)) revoke(threadId, candidate);
        }).catch(error => diagnostic.write('runs.pause.failed', { threadId, error: error.message }))
          .finally(() => { if (pending.get(threadId) === candidate.turnId && stopReplies.delete(threadId)) check(); });
      }
      check();
    };
    const timer = setTimeout(finish, 2500);
    pausing = { pending, waiting, stopReplies, pause, revoke, check };
    pause(restartable);
    return true;
  }
  function dispose() {
    quitting = true;
    clearInterval(scheduleTimer); clearInterval(diagnosticTimer);
    for (const agent of agents.values()) agent.wakeLock.clear();
    conversations.history.close(); conversations.sync.close(); shared.close();
    connection.disconnect();
  }
  ipcMain.handle('conversation-sync', (event, version) => { checkSender(event); return conversations.statusUpdate(version); });
  ipcMain.handle('request-conversation', async (event, id) => {
    checkSender(event);
    if (typeof id !== 'string' || !id || id.length > 200 || !conversations.history.enabled) throw new Error('Select a local Codex conversation first.');
    if (conversations.history.importing.has(id)) throw new Error('Wait for this conversation’s history to finish loading before taking ownership.');
    const session = connection.session, machine = scheduleMachine(), namespace = shared.key;
    const current = () => { if (session !== connection.session || machine !== scheduleMachine() || namespace !== shared.key) throw new Error('Conversation connection changed.'); };
    if (!conversations.catalog('thread', id)?.project && !conversations.history.record(id)?.workspace) {
      const selected = await dialog.showOpenDialog(window, { title: 'Choose this conversation’s folder on this computer', properties: ['openDirectory'], defaultPath: settings.localCwd });
      current(); if (selected.canceled) return conversations.status();
      const root = fs.realpathSync(selected.filePaths[0]);
      if (!fs.statSync(root).isDirectory()) throw new Error('Choose an existing folder.');
      conversations.sync.state.localHistory[id] = { ...conversations.history.record(id), workspace: root }; await conversations.sync.saveAsync();
    }
    current(); await conversations.history.request(id); setImmediate(tickSchedules); return conversations.status();
  });
  ipcMain.handle('cancel-conversation-request', async (event, id) => {
    checkSender(event);
    if (typeof id !== 'string' || !id || id.length > 200 || id.startsWith('agent:') || !shared.enabled || settings.mode !== 'local') throw new Error('Select a local Codex conversation first.');
    const session = connection.session, machine = scheduleMachine(), namespace = shared.key;
    await conversations.history.cancelRequest(id);
    if (session !== connection.session || machine !== scheduleMachine() || namespace !== shared.key) throw new Error('Conversation connection changed.');
    return conversations.status();
  });
  ipcMain.handle('retry-history-sync', (event, id) => {
    checkSender(event);
    if (!conversations.history.enabled || typeof id !== 'string' || !id || id.length > 200 || id.startsWith('agent:')) throw new Error('History sync is not available for this conversation.');
    conversations.history.retry(id);
    setImmediate(() => conversations.tick().catch(error => conversations.sync.failed(error)));
  });
  ipcMain.handle('retry-conversation-sync', (event, key) => {
    checkSender(event);
    let identity;
    try { identity = JSON.parse(key); } catch { throw new Error('Invalid sync item.'); }
    if (!Array.isArray(identity) || identity.length !== 3 || identity.some(part => typeof part !== 'string' || !part)) throw new Error('Invalid sync item.');
    return conversations.sync.retry(key);
  });
  ipcMain.handle('resolve-sync-conflict', async (event, key, choice, version) => {
    checkSender(event);
    let identity;
    try { identity = JSON.parse(key); } catch { throw new Error('Invalid sync conflict.'); }
    if (!Array.isArray(identity) || identity.length !== 3 || identity.some(part => typeof part !== 'string' || !part)) throw new Error('Invalid sync conflict.');
    if (identity[0] === 'thread') return conversations.resolveTitle(key, choice, version);
    if (identity[0] === 'history') {
      if (identity[1] !== scheduleMachine() || !conversations.history.enabled) throw new Error('Open this conversation on its computer before choosing its history.');
      if (choice === 'remote') {
        await conversations.history.useRemote(identity[2], apply => conversations.sync.resolve(key, choice, version, apply));
        return { ...conversations.status(), reloadedThread: identity[2] };
      }
      await conversations.history.verify(identity[2]);
    }
    await conversations.sync.resolve(key, choice, version); return conversations.status();
  });
  ipcMain.handle('map-sync-project', (event, id, root) => {
    checkSender(event);
    const binding = conversations.binding(id);
    if (conversations.history.importing.size || binding && binding.root !== root && (shared.running || editLocks.size || [...agents.values()].some(agent => agent.wakeLock.id !== null))) throw new Error('Finish loading history, running tasks and message edits before changing the project folder.');
    return conversations.bind(id, root);
  });
  ipcMain.handle('schedule-sharing', event => { checkSender(event); return shared.settings(); });
  ipcMain.handle('schedule-storage', event => { checkSender(event); return shared.storageInfo(); });
  ipcMain.handle('save-schedule-sharing', async (event, value) => {
    checkSender(event);
    const result = await shared.configure(value, options => {
      if (scheduler.running || editLocks.size) throw new Error('Close message editors and wait for scheduled delivery before changing sharing.');
      const changingServer = serverKey(options) !== shared.key;
      if (conversations.sync.running || conversations.history.running || conversations.history.importing.size ||
          changingServer && (drafts.hasPendingCaptures(pending => pending.namespace === shared.key) || conversations.sync.pending({ excludeWaitingTitles: true }))) {
        throw new Error('Finish syncing conversation changes before changing the sync destination.');
      }
    });
    setupAndroidCompanion(settings);
    setImmediate(tickSchedules);
    return result;
  });
  ipcMain.handle('sync-schedules', async event => { checkSender(event); await Promise.all([shared.tick(), conversations.tick({ uploadHistoryNow: true })]); return shared.settings(); });
  ipcMain.handle('scheduled-tasks', event => { checkSender(event); return shared.summaries(); });
  ipcMain.handle('schedule-message', (event, message, hours) => {
    checkSender(event);
    if (!connection.ready || message?.machine !== scheduleMachine()) throw new Error('Connect to the message’s machine before scheduling it.');
    if (shared.enabled) return shared.create(message, hours);
    const task = schedules.enqueue(message, hours);
    schedulesChanged(); return task;
  });
  ipcMain.handle('cancel-scheduled-task', (event, id) => {
    checkSender(event);
    if (shared.owns(id)) return shared.mutation('cancel', { id });
    const task = schedules.cancel(id); schedulesChanged(); return task;
  });
  ipcMain.handle('send-scheduled-task-now', async (event, id) => {
    checkSender(event);
    if (typeof id !== 'string' || !id || id.length > 200) throw new Error('Invalid schedule identity.');
    if (!connection.ready) throw new Error('Connect to the message’s machine before sending it.');
    const machine = scheduleMachine(), task = schedules.tasks.find(task => task.id === id);
    if (task?.sharedConflict) throw new Error(task.sharedConflict);
    if (shared.owns(id)) await shared.runNow(id, machine);
    else {
      if (!task || (task.machine || 'access:local') !== machine) throw new Error('Open this scheduled message on its original machine.');
      if (editLocks.has(task.threadId)) throw new Error('Close the scheduled editor before sending this message.');
      schedules.runNow(id); schedulesChanged();
    }
    setImmediate(tickSchedules);
  });
  ipcMain.handle('dismiss-scheduled-task', async (event, id) => {
    checkSender(event);
    if (!shared.enabled || !shared.owns(id)) throw new Error('Reconnect shared schedules before dismissing a delivery.');
    const result = await dialog.showMessageBox(window, {
      type: 'warning', title: 'Check scheduled delivery', message: 'Have you checked this conversation on the sending computer?',
      detail: 'Dismiss only after checking whether the message was sent and its run finished. This will not resend it. Later scheduled messages can then run.',
      buttons: ['Cancel', 'Dismiss after checking'], defaultId: 0, cancelId: 0
    });
    checkSender(event);
    if (result.response === 1) return shared.mutation('dismiss', { id });
  });
  const scheduledEdit = (id, token) => {
    const task = schedules.get(id);
    if (!task || task.status !== 'pending') throw new Error('This scheduled message is no longer pending.');
    if ((task.machine || 'access:local') !== scheduleMachine()) throw new Error('Open this scheduled message on its original machine.');
    if (!token || editLocks.get(task.threadId) !== token) throw new Error('Reopen the scheduled message editor before saving.');
    return task;
  };
  const sharedEdit = async (id, token) => {
    const threadId = [...editLocks].find(([, value]) => value === token)?.[0];
    if (!threadId) throw new Error('Reopen the scheduled message editor before saving.');
    await shared.verify(token);
    const task = await shared.bridge.call('get', { id: shared.acceptedId(id), token });
    if (task.machine !== scheduleMachine() || task.threadId !== threadId) throw new Error('Open this scheduled message in its original conversation.');
    return task;
  };
  ipcMain.handle('scheduled-task', (event, id, token) => { checkSender(event); return shared.owns(id) ? sharedEdit(id, token) : scheduledEdit(id, token); });
  ipcMain.handle('edit-scheduled-task', (event, id, patch, token) => {
    checkSender(event);
    if (shared.owns(id)) return sharedEdit(id, token).then(() => shared.mutation('edit', { id, patch, token }));
    scheduledEdit(id, token);
    const task = schedules.edit(id, patch);
    schedulesChanged(); return task;
  });
  ipcMain.handle('preferences', event => { checkSender(event); return conversations.visiblePreferences(); });
  let shortcutProposal;
  ipcMain.on('answer-shortcut', (event, id, approved) => {
    checkSender(event);
    if (shortcutProposal && shortcutProposal.id === id) shortcutProposal.finish(approved === true);
  });
  function confirmShortcut(proposal, signal) {
    if (shortcutProposal) throw new Error('Another shortcut change is awaiting approval.');
    if (signal.aborted || !window || window.isDestroyed()) return false;
    const id = randomUUID(), view = window.webContents;
    return new Promise(resolve => {
      const cancel = () => finish(false);
      const navigating = event => { if (event.isMainFrame) cancel(); };
      const timer = setTimeout(cancel, 50000);
      function finish(approved) {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        view.removeListener('did-start-navigation', navigating);
        shortcutProposal = null;
        resolve(approved);
        if (!view.isDestroyed()) view.send(channel('shortcut-proposal'), { id });
      }
      shortcutProposal = { id, finish };
      signal.addEventListener('abort', cancel, { once: true });
      view.on('did-start-navigation', navigating);
      view.send(channel('shortcut-proposal'), { id, ...proposal });
    });
  }
  const shortcutFilters = [{ name: 'Remote shortcuts', extensions: ['json'] }];
  ipcMain.handle('export-shortcuts', async (event, shortcuts) => {
    checkSender(event);
    const data = shortcutFile(shortcuts);
    const result = await dialog.showSaveDialog(window, { title: 'Export shortcuts', defaultPath: 'remote-codex-shortcuts.json', filters: shortcutFilters });
    if (result.canceled) return false;
    checkSender(event);
    await fs.promises.writeFile(result.filePath, data, { mode: 0o600 });
    return true;
  });
  ipcMain.handle('import-shortcuts', async (event, existing) => {
    checkSender(event);
    const result = await dialog.showOpenDialog(window, { title: 'Import shortcuts', properties: ['openFile'], filters: shortcutFilters });
    if (result.canceled) return null;
    checkSender(event);
    const file = await fs.promises.open(result.filePaths[0], 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('Choose a JSON file up to 2 MiB.');
      return parseShortcutFile(await file.readFile('utf8'), existing);
    } finally { await file.close(); }
  });
  ipcMain.handle('save-preferences', (event, patch, expectedShortcuts) => {
    checkSender(event);
    if (patch && (Object.hasOwn(patch, 'shortcutMove') || Object.hasOwn(patch, 'shortcuts'))) {
      return saveShortcuts(conversations, patch, expectedShortcuts);
    }
    const note = patch?.conversationNote, messagePin = patch?.messagePin;
    const previous = note || messagePin?.pinned === false ? preferences.read() : null;
    const previousNote = note && (previous.conversationNotes?.[note.machine]?.[note.threadId] || '');
    const removedMessagePin = messagePin?.pinned === false
      ? previous.messagePins?.[messagePin.machine]?.[messagePin.threadId]?.find?.(pin => pin.itemId === messagePin.itemId)
      : null;
    const result = preferences.update(patch, { messagePinNamespace: shared.key });
    if (removedMessagePin) pinLog.write('message.unpinned', {
      machine: messagePin.machine, threadId: messagePin.threadId, turnId: removedMessagePin.turnId, itemId: removedMessagePin.itemId
    });
    if (patch.historySyncMinutes !== undefined) {
      conversations.history.setSyncInterval(result.historySyncMinutes);
      setImmediate(() => conversations.tick().catch(error => conversations.sync.failed(error)));
    }
    if (note) conversations.sync.capture('note', note.machine, note.threadId, result.conversationNotes[note.machine][note.threadId] || null, false, undefined, note.expected !== undefined && note.expected !== previousNote);
    if (patch.finishedThread) { const { machine, threadId, finished } = patch.finishedThread; conversations.sync.capture('finished', machine, threadId, finished); }
    return conversations.visiblePreferences(result);
  });
  ipcMain.on('save-conversation-state', (event, conversationState, change) => {
    try {
      checkSender(event);
      if (change) {
        if (!['unread', 'completion'].includes(change.field) || typeof change.threadId !== 'string' || !change.threadId || change.threadId.length > 200 || change.field === 'unread' && typeof change.value !== 'boolean' || change.field === 'completion' && change.value !== null && !['completed', 'failed', 'interrupted'].includes(change.value)) throw new Error('Invalid conversation marker change.');
        if (change.seenTurnIds !== undefined && (!Array.isArray(change.seenTurnIds) || change.seenTurnIds.length > 1000 || change.seenTurnIds.some(id => typeof id !== 'string' || !id || id.length > 200))) throw new Error('Invalid observed conversation turns.');
        const saved = preferences.read().conversationStates?.[conversationState.machine] || { unread: [], completions: {} };
        const unread = new Set(saved.unread), completions = { ...saved.completions };
        if (change.field === 'unread') { if (change.value) unread.add(change.threadId); else unread.delete(change.threadId); }
        else { if (change.value) completions[change.threadId] = change.value; else delete completions[change.threadId]; }
        conversationState = { machine: conversationState.machine, unread: [...unread], completions };
      }
      preferences.update({ conversationState });
      if (change) {
        const value = change.field === 'completion' ? completionValue(change.value, typeof change.turnId === 'string' ? change.turnId : undefined) : change.value;
        const completedTurn = change.field === 'completion' && change.value === null && conversations.catalog('completion', change.threadId, conversationState.machine)?.turnId;
        const observedTurn = completedTurn && change.seenTurnIds?.includes(completedTurn) ? completedTurn : change.turnId;
        conversations.sync.capture(change.field, conversationState.machine, change.threadId, value, false, observedTurn);
      }
      event.returnValue = { ok: true };
    }
    catch (error) { event.returnValue = { error: error.message }; }
  });
  ipcMain.handle('queues', event => {
    checkSender(event);
    return queues.list(error => diagnostic.write('queue.load.failed', { error: error.message }));
  });
  ipcMain.handle('save-queue', (event, queue) => {
    checkSender(event);
    try { queues.save(queue); diagnostic.write('queue.saved', { machine: queue.machine, threadId: queue.thread.id, queueLength: queue.messages.length, paused: queue.paused }); }
    catch (error) { diagnostic.write('queue.save.failed', { threadId: queue?.thread?.id, error: error.message }); throw error; }
  });
  ipcMain.handle('settings', event => { checkSender(event); return publicSettings(); });
  ipcMain.handle('providers', event => { checkSender(event); return connection.listProviders(settings); });
  ipcMain.handle('copy-text', (event, text) => {
    checkSender(event);
    if (typeof text !== 'string') throw new Error('Invalid clipboard text.');
    clipboard.writeText(text);
  });
  ipcMain.handle('read-image', (event, file, context) => { checkSender(event); return readImage(connection.connectionFor(connection.providerFor({}, context)), file); });
  function fileLinkContext(context) {
    const options = settings, session = connection.session, namespace = shared.key;
    const mapping = conversations.fileMapping(context?.threadId);
    const current = () => { if (settings !== options || connection.session !== session || context?.machine !== scheduleMachine() || shared.key !== namespace || conversations.fileMapping(context?.threadId)?.root !== mapping?.root) throw new Error('The conversation’s machine changed. Open the file link again.'); };
    current();
    return { cwd: context?.cwd, settings: options, current, mapPath: file => mapProjectPath(file, mapping) };
  }
  ipcMain.handle('link-menu', async (event, href, context) => {
    checkSender(event);
    if (typeof href !== 'string' || !href.trim() || href.length > 8192 || /[\u0000-\u001f\u007f]/.test(href)) throw new Error('Invalid link.');
    const menuWindow = window;
    let target = href.trim(), reveal;
    if (!/^(?:https?|codex):/i.test(target)) {
      const fileContext = fileLinkContext(context);
      const { file, line, column } = parseFileLink(target, fileContext.cwd);
      const mapped = fileContext.mapPath(file);
      target = mapped + (line ? `:${line}${column ? ':' + column : ''}` : '');
      if (fileContext.settings.mode === 'local' && path.isAbsolute(mapped) && (await fs.promises.stat(mapped).catch(() => null))?.isFile()) {
        reveal = async () => {
          if (window !== menuWindow || menuWindow.isDestroyed()) return;
          try { await openFileLink(href, { ...fileContext, opener: 'reveal', reveal: file => shell.showItemInFolder(file) }); }
          catch (error) { if (window === menuWindow && !menuWindow.isDestroyed()) dialog.showErrorBox('Could not open containing folder', error.message); }
        };
      }
      fileContext.current();
    }
    const menu = [{ label: 'Copy link', click: () => clipboard.writeText(target) }];
    if (reveal) menu.push({ label: 'Open containing folder', click: reveal });
    if (window === menuWindow && !menuWindow.isDestroyed()) Menu.buildFromTemplate(menu).popup({ window: menuWindow });
  });
  let fileOpens = Promise.resolve();
  ipcMain.handle('open-link', (event, href, context) => {
    checkSender(event);
    if (typeof href === 'string' && /^https?:/i.test(href.trim())) return openWebLink(href, url => shell.openExternal(url));
    const fileContext = fileLinkContext(context), { current } = fileContext;
    const opener = preferences.read().fileOpener || 'vscode';
    const opening = fileOpens.then(() => openFileLink(href, {
      ...fileContext, opener, clampLine: context?.clampLine === true,
      readFile: async file => {
        current();
        const result = await connection.connectionFor(connection.providerFor({}, context)).call('fs/readFile', { path: file });
        current();
        const data = result.dataBase64;
        if (typeof data !== 'string' || data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new Error('Could not read the current file to locate its changed line.');
        return Buffer.from(data, 'base64').toString('utf8');
      },
      openExternal: url => shell.openExternal(url), reveal: file => shell.showItemInFolder(file), application: url => app.getApplicationNameForProtocol(url)
    }));
    fileOpens = opening.catch(() => {});
    return opening;
  });
  ipcMain.handle('pins', event => { checkSender(event); const archived = new Set(preferences.read().archivedThreads?.[scheduleMachine()] || []); return pins.get(settings).filter(id => !archived.has(id)); });
  ipcMain.handle('set-pin', (event, threadId, pinned) => {
    checkSender(event);
    if (!connection.ready) throw new Error('Connect to a coding agent first.');
    const result = pins.set(settings, threadId, pinned);
    const machine = scheduleMachine();
    conversations.sync.capture('pin', machine, threadId, pinned); return result;
  });
  ipcMain.handle('choose-key', async event => {
    checkSender(event);
    const result = await dialog.showOpenDialog(window, { title: 'Choose SSH private key', properties: ['openFile'], defaultPath: path.join(app.getPath('home'), '.ssh') });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle('connect', async (event, value) => {
    checkSender(event);
    const next = connectionOptions(value, connection.registry);
    const release = reserveMachine(profileId, next);
    try {
      const key = connectionKey(next);
      const transfer = key !== scheduleMachine() && await prepareTransfer(profileId, key);
      return await connectMachine(next, transfer);
    } finally { release(); }
  });
  async function connectMachine(next, transfer) {
    const changes = connection.changes(next);
    const running = [...agents.values()].some(agent => agent.wakeLock.id !== null);
    if (connection.session && !changes.machineChanged && (running || !connection.conversationMcp?.remoteFailed)) {
      if (changes.providers.some(provider => agents.has(provider) && agents.get(provider).wakeLock.id !== null)) throw new Error('Finish or stop this agent’s running tasks before changing its settings.');
      if (JSON.stringify(next) !== JSON.stringify(settings)) saveSettings(next, transfer);
      const result = changes.providers.length ? await connection.reconfigure(next) : await connection.recover();
      setupAndroidCompanion(next);
      conversations.history.restore();
      setImmediate(tickSchedules);
      return { ...result, connected: connection.ready, options: publicSettings() };
    }
    if (running) throw new Error('Finish or stop running tasks before changing the connection.');
    releaseEditors();
    try {
      const result = await connection.connect(next, () => createConversationMcp(connection, conversations, directory, {
        confirmShortcut, options: next, onTunnelError: () => diagnostic.write('shortcut.tunnel.unavailable', {})
      }).catch(error => {
        diagnostic.write('conversation.mcp.failed', { error: error.message });
      }));
      saveSettings(next, transfer);
      setupAndroidCompanion(next);
      conversations.history.restore();
      setImmediate(tickSchedules);
      const continuations = interruptedRuns.splice(0).filter(run => run.continuation && next.mode === 'local' && run.machine === scheduleMachine());
      return { ...result, options: publicSettings(), continuations };
    } catch (error) {
      connection.disconnect();
      connection.emit('notification', { method: 'connection/closed', params: { message: error.message } });
      throw error;
    }
  }
  ipcMain.handle('use-usage-reset', resets.use);
  ipcMain.handle('set-zcode-auto-reset', async (event, machine, enabled) => {
    const saved = await resets.configure(event, machine, enabled);
    if (saved) checkZCodeReset();
    return saved;
  });
  ipcMain.handle('rpc', async (event, method, params, context) => {
    checkSender(event);
    if (!methods.has(method)) throw new Error('Unsupported agent operation.');
    if (!connection.ready) throw new Error('Connect to a coding agent first.');
    if (method === 'turn/interrupt') {
      forgetStart(params?.threadId);
      if (restartable.get(params?.threadId)?.turnId === params?.turnId) restartable.delete(params?.threadId);
      if (pausing?.pending.get(params.threadId) === params.turnId && params.turnId) {
        preferences.finishRun(scheduleMachine(), params.threadId, params.turnId, connection.providerFor(params, context));
        if (pausing.stopReplies.delete(params.threadId)) pausing.check();
      }
    }
    const startsWork = ['turn/start', 'thread/edit', 'review/start', 'turn/steer', 'thread/compact/start', 'queue/sendNow', 'queue/resume'].includes(method);
    if (startsWork && (pausing || quitting)) throw new Error('The application is closing.');
    const refreshHistory = method === 'thread/read' && params?.refreshSyncedHistory === true;
    if (params && Object.hasOwn(params, 'refreshSyncedHistory')) {
      if (method !== 'thread/read' || typeof params.refreshSyncedHistory !== 'boolean') throw new Error('Invalid history refresh request.');
      params = { ...params }; delete params.refreshSyncedHistory;
    }
    const rpcMachine = scheduleMachine(), rpcSession = connection.session, rpcSyncKey = shared.key;
    const observed = shared.enabled && (method === 'thread/read' || method === 'thread/resume') ? conversations.threadObservation() : undefined;
    if (shared.enabled && params?.threadId) {
      if (['thread/read', 'thread/turns/list', 'thread/items/read', 'thread/items/list', 'thread/fork'].includes(method)) {
        const threadId = method === 'thread/read' ? connection.threadIdentity('codex', params.threadId) : params.threadId;
        await conversations.history.read(threadId, { refresh: refreshHistory });
      }
      if (method === 'thread/archive') await conversations.history.verify(params.threadId, false, undefined, { loadHistory: false });
      else if (method === 'thread/resume' || method === 'turn/steer') await conversations.history.verify(params.threadId, false, undefined, { allowOffline: true });
      else if (['turn/interrupt', 'thread/revert', 'thread/name/set', 'thread/settings/update', 'thread/metadata/update'].includes(method)) await conversations.history.verify(params.threadId, method === 'turn/interrupt', method === 'turn/interrupt' ? params.turnId : undefined);
      if (connection.session !== rpcSession || scheduleMachine() !== rpcMachine || shared.key !== rpcSyncKey) throw new Error('Conversation connection changed. Try again.');
    }
    if (shared.enabled && ['thread/resume', 'turn/start', 'turn/steer', 'thread/revert', 'review/start'].includes(method) && params?.threadId) {
      const binding = conversations.threadBinding(params.threadId);
      if (binding && ['thread/resume', 'turn/start'].includes(method)) {
        params = { ...params, cwd: binding.root };
        if (binding.provider === 'codex' && method === 'thread/resume') params.runtimeWorkspaceRoots = [binding.root];
        if (params.sandboxPolicy?.type === 'workspaceWrite') params.sandboxPolicy = { ...params.sandboxPolicy, writableRoots: [binding.root] };
      }
    }
    if (method === 'thread/resume' && settings.mode === 'local') {
      const local = conversations.history.record(params.threadId);
      if (typeof local?.goalsEnabled === 'boolean') params = { ...params, config: { ...params.config, 'features.goals': local.goalsEnabled } };
    }
    if (scheduler.dispatching.has(params?.threadId) && ['turn/start', 'thread/resume', 'thread/archive', 'thread/revert'].includes(method)) {
      diagnostic.write('rpc.scheduler.busy', { method, threadId: params.threadId });
      throw new Error('A scheduled message is being sent to this chat; try again shortly.');
    }
    if (method === 'thread/list' && params?.archived === true) {
      const provider = connection.providerFor(params, context);
      const hidden = params.cursor ? [] : (preferences.readForList().archivedThreads?.[rpcMachine] || []).filter(id => agentTarget(id, 'thread').provider === provider);
      const query = { provider, archived: true, cursor: params.cursor, limit: 100, modelProviders: [] };
      if (!params.cursor && !connection.supports('thread/archive', provider)) {
        if (!hidden.length) return { data: [], nextCursor: null };
        query.archivedIds = hidden.map(id => agentTarget(id, 'thread').value);
      }
      const appOnly = !params.cursor && !query.archivedIds ? hidden.map(id => ({ ...conversations.archivedThread(id), id, provider })) : [];
      const page = await connection.call(method, query);
      return { ...page, hidden: appOnly };
    }
    if (method === 'thread/unarchive') {
      const provider = connection.providerFor(params, context);
      const { threadId } = params;
      const native = connection.supports(method, provider) && !params.appOnly;
      if (!native && !preferences.readForList().archivedThreads?.[rpcMachine]?.includes(threadId)) {
        const pending = conversations.sync.state?.pending.findLast(op => op.kind === 'thread' && op.id === threadId && op.machine === rpcMachine);
        if (pending?.value !== null) throw new Error('This conversation is no longer archived.');
      }
      const saved = !native && provider === 'codex' && conversations.history.enabled && conversations.history.manifest(threadId)?.id === threadId && (conversations.archivedThread(threadId) || { id: threadId, provider });
      const thread = saved || (await connection.call(native ? method : 'thread/read', { threadId })).thread;
      if (rpcSession !== connection.session || rpcMachine !== scheduleMachine() || rpcSyncKey !== shared.key) throw new Error('Conversation connection changed. Refresh the archive.');
      if (thread?.id !== threadId) throw new Error('Could not verify the restored conversation.');
      conversations.restore(thread);
      return { thread };
    }
    if (method === 'thread/archive') {
      const localArchive = !connection.supports(method, connection.providerFor(params, context));
      if (shared.enabled) await shared.refresh();
      if (rpcSession !== connection.session || rpcMachine !== scheduleMachine() || rpcSyncKey !== shared.key) throw new Error('Conversation connection changed. Try again.');
      if (localArchive) {
        const { thread, queuedMessageCount } = await connection.call('thread/read', { threadId: params.threadId }, undefined, context);
        if (thread.status?.type === 'active') throw new Error('Stop the running task before archiving.');
        if (queuedMessageCount) throw new Error('Send or remove queued messages before archiving.');
      }
      if (shared.summaries().some(task => task.threadId === params.threadId && (task.machine || 'access:local') === scheduleMachine() && (['pending', 'claimed', 'sending', 'unconfirmed'].includes(task.status) || task.active))) throw new Error('Cancel or check scheduled messages before archiving this chat.');
      if (rpcSession !== connection.session || rpcMachine !== scheduleMachine() || rpcSyncKey !== shared.key) throw new Error('Conversation connection changed. Try again.');
      if (queues.hasMessages(rpcMachine + ':' + params.threadId)) throw new Error('Send or remove queued messages before archiving.');
      const options = settings;
      const pinned = pins.get(options).includes(params.threadId);
      if (pinned) pins.set(options, params.threadId, false, 'archive');
      let result, missingNative = false;
      try {
        if (localArchive) { conversations.archive(params.threadId); result = {}; }
        else result = await connection.call(method, params, undefined, context);
      }
      catch (error) {
        missingNative = conversations.history.enabled && rpcSession === connection.session && rpcMachine === scheduleMachine() && rpcSyncKey === shared.key && !params.threadId.startsWith('agent:') && /^(?:thread not loaded:|no rollout found for thread id )/i.test(error.message);
        if (!missingNative && pinned) {
          try { pins.set(options, params.threadId, true, 'archive-rollback'); }
          catch (pinError) { throw new Error(`Archive failed: ${error.message}. Could not restore its pin: ${pinError.message}`); }
        }
        if (!missingNative) throw error;
        result = {};
      }
      if (shared.enabled && shared.key === rpcSyncKey) {
        try {
          if (pinned) conversations.sync.capture('pin', rpcMachine, params.threadId, false);
          if (!localArchive) conversations.sync.capture('thread', rpcMachine, params.threadId, null);
        } catch (error) { conversations.sync.failed(error); if (missingNative) { if (pinned) pins.set(options, params.threadId, true, 'archive-rollback'); throw error; } }
      }
      return missingNative ? { appOnly: true } : result;
    }
    if (method === 'thread/edit' || method === 'thread/revert' && shared.enabled) {
      const token = editLocks.get(params.threadId);
      if (!token) throw new Error('Reopen the message editor before editing history.');
      if (shared.enabled) await shared.verify(token);
      if (method === 'thread/revert' && context?.repairReasoning === true) {
        await conversations.history.repairReasoning(params.threadId);
        if (shared.key !== rpcSyncKey || scheduleMachine() !== rpcMachine || connection.session !== rpcSession || editLocks.get(params.threadId) !== token) throw new Error('Conversation connection changed. Reopen the message editor.');
        await shared.verify(token);
      }
      if (shared.key !== rpcSyncKey || scheduleMachine() !== rpcMachine || connection.session !== rpcSession || editLocks.get(params.threadId) !== token || scheduler.dispatching.has(params.threadId)) throw new Error('Conversation state changed. Reopen the message editor.');
    }
    if (method === 'thread/name/set') manualNames.add(JSON.stringify([settings.provider, settings.mode, settings.host, settings.port, params.threadId]));
    if (shared.enabled && method === 'project/list' && !params?.cursor) conversations.nativeProjects.clear();
    let result;
    const searchPreview = context?.searchPreview;
    const searchContext = method === 'thread/list' && typeof params?.searchTerm === 'string' && Number.isSafeInteger(searchPreview)
      ? { ...context, onSearchTitles: rows => {
        if (event.sender.isDestroyed() || shared.key !== rpcSyncKey || scheduleMachine() !== rpcMachine || connection.session !== rpcSession) return;
        try {
          if (!rows.length) return;
          const threads = conversations.threads(rows, params.projectId, params.searchTerm, { capture: false, includeShared: false });
          if (threads.length) event.sender.send(channel('notification'), { method: 'thread/search/titles', params: { searchPreview, threads } });
        } catch (error) { diagnostic.write('threads.search-preview.failed', { error: error.message }); }
      } } : context;
    const reservation = params?.threadId && ['turn/start', 'review/start', 'thread/compact/start'].includes(method) ? await conversations.history.begin(params.threadId, method, {
      repairReasoning: method === 'turn/start' && context?.repairReasoning === true,
      ...(method === 'turn/start' ? { allowOffline: true } : {}),
      ...(method === 'review/start' ? { delivery: params.delivery } : {})
    }) : null;
    if (startsWork && (pausing || quitting || connection.session !== rpcSession)) {
      if (reservation) await conversations.history.end(params.threadId, reservation).catch(error => conversations.sync.failed(error));
      throw new Error(pausing || quitting ? 'The application is closing.' : 'Conversation connection changed. Try again.');
    }
    const candidate = settings.mode === 'local' && ['turn/start', 'thread/edit'].includes(method) && context?.resumeOnQuit
      ? { provider: connection.providerFor(params, context), settings: { ...context.resumeOnQuit } } : null;
    if (candidate?.provider === 'zcode') {
      const commandId = randomUUID();
      params = { ...params, commandId };
      candidate.settings.sourceCommandId = agentId(candidate.provider, 'turn', commandId);
    }
    if (candidate) startingRuns.set(params.threadId, candidate);
    else if (startsWork) forgetStart(params.threadId);
    try {
      result = shared.enabled && method === 'thread/list'
        ? await conversations.threadPage(params, searchContext, () => shared.key === rpcSyncKey && scheduleMachine() === rpcMachine && connection.session === rpcSession)
        : await connection.call(method, params, undefined, searchContext);
      if (method === 'account/rateLimits/read' && connection.session === rpcSession && connection.providerFor(params, context) === 'zcode') {
        checkZCodeReset(result, params?.model);
      }
    }
    catch (error) {
      const uncertain = error.uncertain || /timeout|timed out|did not publish its conversation state in time/i.test(error.message);
      if (!uncertain && candidate && startingRuns.get(params.threadId) === candidate) forgetStart(params.threadId);
      if (error.providerErrors?.length && ['model/list', 'collaborationMode/list', 'thread/list', 'project/list'].includes(method)) {
        return { data: [], nextCursor: null, errors: error.providerErrors, failed: true };
      }
      if (reservation) {
        conversations.history.uncertain(params.threadId, reservation);
        if (connection.ready && !uncertain && !/connection|closed|disconnect/i.test(error.message)) await conversations.history.end(params.threadId, reservation).catch(failure => conversations.sync.failed(failure));
      }
      if (shared.enabled && params?.threadId && conversations.catalog('thread', params.threadId) && /not found|does not exist|no such|unknown thread/i.test(error.message)) throw new Error(conversations.history.enabled ? 'This conversation’s history has not finished syncing. Keep its owning computer open and try again.' : 'This coding agent’s history is on another computer. Connect to its shared server to continue it.');
      throw error;
    }
    if (candidate && result.turn?.status === 'inProgress' && result.turn.id && ownsTurn(candidate, result.turn)) confirmRun(params.threadId, candidate, result.turn);
    else if (candidate && startingRuns.get(params.threadId) === candidate) forgetStart(params.threadId);
    if (reservation) await conversations.history.started(params.threadId, reservation, result).catch(error => conversations.sync.failed(error));
    if (shared.key !== rpcSyncKey || scheduleMachine() !== rpcMachine || connection.session !== rpcSession) return result;
    if (method === 'thread/turns/list') {
      for (const turn of result.data || []) {
        if (turn.status === 'failed') conversations.history.observeError(params.threadId, turn.error);
        if (context?.messagesOnly) turn.items = (turn.items || []).filter(item => ['userMessage', 'agentMessage', 'plan', 'exitedReviewMode'].includes(item.type));
      }
    }
    try {
      if (shared.enabled && method === 'project/list') result.data = result.nextCursor ? result.data.map(project => conversations.captureProject(project)) : conversations.projects(result.data);
      if (result?.project && (shared.enabled || ['project/create', 'project/update'].includes(method))) result.project = conversations.captureProject(result.project, true);
      if (method === 'thread/metadata/update' && typeof params.projectId === 'string') conversations.captureThreadProject(params.threadId, params.projectId);
      if (method === 'thread/name/set') conversations.captureThreadName(params.threadId, result?.thread?.name ?? params.name);
      else if (shared.enabled && result?.thread) {
        result.thread = conversations.captureThread(result.thread, undefined, observed);
        const record = conversations.threadRecord(result.thread.id), binding = record?.project && conversations.binding(record.project);
        if (binding) result.thread = { ...result.thread, cwd: binding.root, projectId: binding.nativeId };
      }
    } catch (error) { conversations.sync.failed(error); }
    if (!shared.enabled && method === 'thread/list') result.data = conversations.threads(result.data, params?.projectId, params?.searchTerm);
    return result;
  });
  const workflowChecks = new Map();
  const abortWorkflowChecks = () => {
    for (const controller of workflowChecks.values()) controller.abort();
  };
  ipcMain.on('cancel-workflow-check', (event, id) => {
    try { checkSender(event); workflowChecks.get(id)?.abort(); }
    catch (error) { diagnostic.write('workflow.cancel.rejected', { error: error.message }); }
  });
  ipcMain.handle('workflow-verdict', async (event, condition, reply, options, id) => {
    checkSender(event);
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || workflowChecks.has(id)) throw new Error('Invalid workflow check ID.');
    const controller = new AbortController();
    workflowChecks.set(id, controller);
    try {
      return await workflowVerdict(condition, reply, titleKey(app.getPath('userData'), safeStorage), options, fetch,
        details => diagnostic.write('workflow.verdict', details), controller.signal);
    } finally { workflowChecks.delete(id); }
  });
  ipcMain.handle('title', (event, threadId, prompt, alternate) => {
    checkSender(event);
    if (typeof threadId !== 'string' || !threadId || threadId.length > 200 || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000) throw new Error('Invalid title request.');
    const options = settings;
    const nameKey = JSON.stringify([options.provider, options.mode, options.host, options.port, threadId]);
    const current = () => connection.ready && settings === options && !manualNames.has(nameKey) && !conversations.hasManualTitle(threadId);
    const task = titleQueue.catch(() => {}).then(async () => {
      if (!current()) return null;
      const before = await readThreadForTitle(connection, threadId, current);
      if (!before || !current()) return null;
      if (before.thread.name) return before.thread.name;
      const name = await generateTitle(prompt, titleKey(app.getPath('userData'), safeStorage), undefined, alternate === true);
      if (!name) return { rejected: true };
      if (!current()) return null;
      const latest = await readThreadForTitle(connection, threadId, current);
      if (!latest || !current()) return null;
      if (latest.thread.name) return latest.thread.name;
      if (!current()) return null;
      await connection.call('thread/name/set', { threadId, name });
      return name;
    });
    titleQueue = task;
    return task;
  });
  ipcMain.handle('respond', (event, id, result) => { checkSender(event); return connection.respond(id, result); });
  connection.on('notification', message => {
    if (!message.machine || message.machine === scheduleMachine()) {
      try { conversations.history.captureAttachment(message); }
      catch (error) { diagnostic.write('conversation.attachment.capture.failed', { threadId: message.params?.threadId, error: error.message }); }
    }
    const params = message.params || {}, machine = message.machine || connection.machine;
    if ((!message.machine || message.machine === scheduleMachine()) && (message.provider || 'codex') === 'codex') {
      if (message.method === 'error') conversations.history.observeError(params.threadId, params.error || params.message);
      if (message.method === 'turn/completed' && params.turn?.status === 'failed') conversations.history.observeError(params.threadId, params.turn.error);
    }
    if (message.provider === 'zcode' && params.turn?.sourceCommandId &&
        (message.method === 'turn/started' || message.method === 'turn/commandUpdated')) {
      const { threadId, turn } = params;
      const run = restartable.get(threadId);
      if (run?.turnId === turn.id && run.settings.historyEpoch === turn.historyEpoch &&
          run.settings.sourceCommandId !== turn.sourceCommandId) {
        restartable.delete(threadId);
        pausing?.revoke(threadId, run);
      }
    }
    if (message.method === 'turn/started') {
      rememberRun(machine, message.provider || 'codex', params.threadId, params.turn?.id);
      const candidate = startingRuns.get(params.threadId);
      if (candidate && params.turn?.id) {
        const fresh = restartable.get(params.threadId)?.turnId !== params.turn.id;
        candidate.pendingHeader = fresh && candidate.provider === 'zcode' ? params.turn : null;
        if (fresh && candidate.settings.sourceCommandId === params.turn.sourceCommandId) confirmRun(params.threadId, candidate, params.turn);
      }
    }
    if (message.method === 'turn/commandUpdated' && message.provider === 'zcode') {
      const { threadId, turn } = params;
      const candidate = startingRuns.get(threadId), header = candidate?.pendingHeader;
      if (header && header.id === turn.id && header.historyEpoch === turn.historyEpoch) {
        candidate.pendingHeader = turn;
        if (candidate.settings.sourceCommandId === turn.sourceCommandId) confirmRun(threadId, candidate, turn);
      }
    }
    if ((message.method === 'item/started' || message.method === 'item/completed') && params.item?.type === 'userMessage' && params.sourceCommandId) {
      const candidate = startingRuns.get(params.threadId), header = candidate?.pendingHeader;
      if (header && !header.sourceCommandId && header.id === params.turnId && header.historyEpoch === params.item.historyEpoch) {
        // Only the first prompt can supply the missing command ID. Later prompts may be steering.
        candidate.pendingHeader = { ...header, sourceCommandId: params.sourceCommandId };
        if (candidate.settings.sourceCommandId === params.sourceCommandId) confirmRun(params.threadId, candidate, header);
      }
    }
    if (message.method === 'turn/completed') {
      const start = startingRuns.get(params.threadId);
      if (start?.settings.sourceCommandId && start.settings.sourceCommandId === params.turn?.sourceCommandId) forgetStart(params.threadId);
      else if (start?.pendingHeader && start.pendingHeader.id === params.turn?.id) start.pendingHeader = null;
      const candidate = restartable.get(params.threadId);
      if (candidate && candidate.turnId === params.turn?.id) restartable.delete(params.threadId);
      const requested = params.turn?.id && pausing?.pending.get(params.threadId) === params.turn.id;
      const changedOwner = candidate?.provider === 'zcode' && params.turn?.sourceCommandId && candidate.settings.sourceCommandId !== params.turn.sourceCommandId;
      if (!requested || params.turn.status !== 'interrupted' || changedOwner) {
        if (requested) pausing.stopReplies.delete(params.threadId);
        try { preferences.finishRun(machine, params.threadId, params.turn?.id, message.provider || 'codex'); }
        catch (error) { diagnostic.write('runs.finish.failed', { threadId: params.threadId, error: error.message }); }
      }
      if (requested && pausing.waiting.delete(params.threadId)) pausing.check();
    }
    if (['connection/closed', 'provider/closed'].includes(message.method)) {
      shared.receiptChecks.clear();
      for (const runs of [startingRuns, restartable]) {
        for (const [id, candidate] of runs) if (message.method === 'connection/closed' || candidate.provider === message.provider) runs.delete(id);
      }
    }
    if (message.method === 'connection/closed') releaseEditors();
    if (message.method === 'provider/closed') releaseEditors(message.provider);
    if (message.method === 'turn/completed' && shared.enabled) { shared.completed(message.params); conversations.history.completed(message.params).catch(error => conversations.sync.failed(error)); setImmediate(tickSchedules); }
    if (message.method === 'thread/compacted' && shared.enabled) { conversations.history.queue.set(message.params.threadId, { id: message.params.threadId }); setImmediate(tickSchedules); }

    if (['turn/started', 'turn/completed', 'thread/status/changed', 'error', 'connection/closed'].includes(message.method)) {
      const params = message.params || {};
      diagnostic.write('native.' + message.method, { provider: message.provider, threadId: params.threadId, turnId: params.turn?.id || params.turnId, status: params.turn?.status || params.status?.type, willRetry: params.willRetry, error: params.turn?.error?.message || params.error?.message || params.message });
    }
    if (message.id !== undefined && !['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/tool/requestUserInput', 'item/permissions/requestApproval', 'mcpServer/elicitation/request'].includes(message.method)) {
      connection.rejectRequest(message.id).catch(error => diagnostic.write('request.decline.failed', { error: error.message }));
      message = { method: 'error', machine: message.machine, provider: message.provider, params: { threadId: params.threadId, message: `Unsupported agent request declined: ${message.method}` } };
    }
    if (window && !window.isDestroyed()) window.webContents.send(channel('notification'), message);
  });
  return {
    schedules, drafts, shared, conversations,
    machine: () => settingsError ? null : scheduleMachine(),
    label: () => settings.mode === 'local' ? 'Local' : settings.host + (Number(settings.port) === 22 ? '' : ':' + settings.port),
    busy: () => startingRuns.size || restartable.size || scheduler.dispatching.size || editLocks.size || [...agents.values()].some(agent => agent.wakeLock.id !== null),
    power(event) {
      diagnostic.write('power.' + event);
      if (event === 'resume') { shared.receiptChecks.clear(); tickSchedules(); }
    },
    pause(event, quit) {
      if (quit) quitting = true;
      if (quit || !quitting) return pauseForExit(event);
    },
    abortWorkflowChecks, releaseEditors, dispose,
    remove() { abortWorkflowChecks(); releaseEditors(); dispose(); unregister(); },
    close() { abortWorkflowChecks(); startingRuns.clear(); restartable.clear(); releaseEditors(); connection.disconnect(); },
    reopen() {
      try { interruptedRuns = preferences.recoverInterruptedRuns(); }
      catch (error) { diagnostic.write('runs.recovery.failed', { error: error.message }); }
    }
  };
}

app.whenReady().then(async () => {
  app.setName('Remote');
  profiles = new MachineProfiles(profile, id => sessions.get(id)?.machine());
  if (profiles.loadError) dialog.showErrorBox('Could not load saved machines', profiles.loadError);
  for (const { id } of profiles.list()) {
    try {
      const session = createMachine(id, await profiles.transferFiles(id, profiles.key(id)));
      sessions.set(id, session);
      await session.drafts.migratePrompts().catch(error => console.error('Could not index saved prompts:', error.message));
    }
    catch (error) {
      if (id === 'primary') throw error;
      machineErrors.set(id, `Could not load this machine. ${error.message}`);
    }
  }
  ipcMain.handle('update-machine', (event, change) => {
    checkSender(event);
    if (change?.action === 'remove' && (sessions.get(change.id)?.busy() || [...reservations.values()].includes(change.id))) {
      throw new Error('Finish or stop running tasks before removing this machine.');
    }
    if (change?.action === 'add') {
      const options = connectionOptions(change.options);
      const key = connectionKey(options);
      const release = reserveMachine(randomUUID(), options);
      const restored = profiles.entries.find(item => item.removed === key);
      return prepareTransfer(restored?.id, key).then(transfer => updateMachine(change, transfer)).finally(release);
    }
    return updateMachine(change);
  });
  function updateMachine(change, transfer) {
    profiles.update(change, id => sessions.set(id, createMachine(id, transfer)));
    if (change.action === 'remove') {
      sessions.get(change.id)?.remove();
      machineErrors.delete(change.id);
      sessions.delete(change.id);
    }
    return machineList();
  }
  for (const event of ['suspend', 'resume']) powerMonitor.on(event, () => sessions.forEach(session => session.power(event)));
  powerMonitor.on('shutdown', event => sessions.forEach(session => session.pause(event, true)));
  app.on('before-quit', event => {
    let pending = false;
    for (const session of sessions.values()) if (session.pause(event, true)) pending = true;
    if (!pending) sessions.forEach(session => session.dispose());
  });
  const logo = new AppLogo(profile);
  const showLogo = () => { if (process.platform === 'darwin') app.dock.setIcon(logo.image); else window?.setIcon(logo.image); };
  showLogo();
  ipcMain.handle('logo', (event, name) => {
    checkSender(event);
    if (name !== undefined) { logo.choose(name); showLogo(); }
    return logo.name;
  });
  const createWindow = () => {
    window = new BrowserWindow({ width: 1180, height: 800, minWidth: 800, minHeight: 580, show: !smoke, title: 'Remote', icon: logo.image, backgroundColor: '#f9f9f6', webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    window.webContents.on('render-process-gone', () => sessions.forEach(session => { session.releaseEditors(); session.abortWorkflowChecks(); }));
    window.webContents.on('did-start-navigation', details => {
      if (details.isMainFrame) sessions.forEach(session => session.abortWorkflowChecks());
    });
    window.on('close', event => sessions.forEach(session => session.pause(event, false)));
    window.loadFile(path.join(__dirname, 'index.html'));
    window.on('closed', () => { sessions.forEach(session => session.close()); window = null; });
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ label: 'Remote', submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'quit' }] }] : []),
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] }
  ]));
  createWindow();
  app.on('activate', () => {
    if (window) return;
    sessions.forEach(session => session.reopen());
    createWindow();
  });
  if (smoke) require('./test/desktop.cjs')({ app, window });
}).catch(error => { console.error(error); app.exit(1); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin' || smoke) app.quit(); });
