const { contextBridge, ipcRenderer: transport } = require('electron');
function draftResult(result) {
  if (result.error) throw new Error(result.error);
  return result.value;
}
function savedDraftRevision(result) {
  draftResult(result);
  return result.revision ?? null;
}
function machineBridge(prefix = '') {
  const subscriptions = new Map();
  const ipcRenderer = {
    send: (name, ...args) => transport.send(prefix + name, ...args),
    sendSync: (name, ...args) => transport.sendSync(prefix + name, ...args),
    invoke: (name, ...args) => transport.invoke(prefix + name, ...args),
    on(name, listener) {
      transport.on(prefix + name, listener);
      subscriptions.set(listener, name);
    },
    removeListener(name, listener) {
      transport.removeListener(prefix + name, listener);
      subscriptions.delete(listener);
    }
  };
  function draftRequest(operation, ...args) { return draftResult(ipcRenderer.sendSync(operation, ...args)); }
  return {
    dispose: () => subscriptions.forEach((name, listener) => ipcRenderer.removeListener(name, listener)),
    settings: () => ipcRenderer.invoke('settings'),
    providers: () => ipcRenderer.invoke('providers'),
    useUsageReset: selection => ipcRenderer.invoke('use-usage-reset', selection),
    setZCodeAutoReset: (machine, enabled) => ipcRenderer.invoke('set-zcode-auto-reset', machine, enabled),
    copyText: text => ipcRenderer.invoke('copy-text', text),
    readImage: (file, context) => ipcRenderer.invoke('read-image', file, context),
    openLink: (href, context) => ipcRenderer.invoke('open-link', href, context),
    linkMenu: (href, context) => ipcRenderer.invoke('link-menu', href, context),
    preferences: () => ipcRenderer.invoke('preferences'),
    logo: name => transport.invoke('logo', name),
    exportShortcuts: shortcuts => ipcRenderer.invoke('export-shortcuts', shortcuts),
    importShortcuts: existing => ipcRenderer.invoke('import-shortcuts', existing),
    savePreferences: (patch, expectedShortcuts) => ipcRenderer.invoke('save-preferences', patch, expectedShortcuts),
    saveConversationState: (value, change) => {
      const result = ipcRenderer.sendSync('save-conversation-state', value, change);
      if (result.error) throw new Error(result.error);
    },
    queues: () => ipcRenderer.invoke('queues'),
    saveQueue: queue => ipcRenderer.invoke('save-queue', queue),
    draft: (target, preview) => draftRequest('read-draft', target, preview ? 'preview' : undefined),
    newChatDrafts: (target, mode = 'new-chat') => draftRequest('read-draft', target, mode),
    composerDraft: target => draftRequest('read-draft', target, 'with-pending'),
    draftRevision: target => draftRequest('draft-revision', target),
    draftIndicators: (machine, ids) => ipcRenderer.invoke('draft-indicators', machine, ids),
    autosaveDraft: (target, patch, expected, writeId) => ipcRenderer.invoke('autosave-draft', target, patch, expected, writeId).then(savedDraftRevision),
    saveDraft: (target, patch, expected, writeId) => savedDraftRevision(ipcRenderer.sendSync('save-draft', target, patch, expected, writeId)),
    consumeDraft: (target, revision, turnId, recovery) => draftRequest('consume-draft', target, revision, turnId, recovery),
    settleDraft: (target, turnId, action) => draftRequest('settle-draft', target, turnId, action),
    clearDraft: (target, expected, writeId) => draftRequest('clear-draft', target, undefined, expected, writeId),
    moveDraft: (source, target, revision) => draftRequest('move-draft', source, target, revision),
    saveNewPrompt: (target, patch) => draftRequest('save-new-prompt', target, patch),
    saveDraftIfEmpty: (target, patch) => draftRequest('save-draft-if-empty', target, patch),
    lastDraft: machine => draftRequest('last-draft', machine),
    editDrafts: threadId => ipcRenderer.invoke('edit-drafts', threadId),
    scheduledTasks: () => ipcRenderer.invoke('scheduled-tasks'),
    scheduleSharing: () => ipcRenderer.invoke('schedule-sharing'),
    scheduleStorage: () => ipcRenderer.invoke('schedule-storage'),
    saveScheduleSharing: value => ipcRenderer.invoke('save-schedule-sharing', value),
    syncSchedules: () => ipcRenderer.invoke('sync-schedules'),
    conversationSync: version => ipcRenderer.invoke('conversation-sync', version),
    requestConversation: id => ipcRenderer.invoke('request-conversation', id),
    cancelConversationRequest: id => ipcRenderer.invoke('cancel-conversation-request', id),
    retryHistorySync: id => ipcRenderer.invoke('retry-history-sync', id),
    retryConversationSync: key => ipcRenderer.invoke('retry-conversation-sync', key),
    resolveSyncConflict: (key, choice, version) => ipcRenderer.invoke('resolve-sync-conflict', key, choice, version),
    mapSyncProject: (id, root) => ipcRenderer.invoke('map-sync-project', id, root),
    scheduledTask: (id, token) => ipcRenderer.invoke('scheduled-task', id, token),
    editScheduledTask: (id, patch, token) => ipcRenderer.invoke('edit-scheduled-task', id, patch, token),
    scheduleMessage: (message, hours) => ipcRenderer.invoke('schedule-message', message, hours),
    cancelScheduledTask: id => ipcRenderer.invoke('cancel-scheduled-task', id),
    sendScheduledTaskNow: id => ipcRenderer.invoke('send-scheduled-task-now', id),
    dismissScheduledTask: id => ipcRenderer.invoke('dismiss-scheduled-task', id),
    editLock: (threadId, token) => ipcRenderer.invoke('edit-lock', threadId, token),
    workflowVerdict: (condition, reply, options, id) => ipcRenderer.invoke('workflow-verdict', condition, reply, options, id),
    cancelWorkflowCheck: id => ipcRenderer.send('cancel-workflow-check', id),
    title: (threadId, prompt, alternate) => ipcRenderer.invoke('title', threadId, prompt, alternate),
    pins: () => ipcRenderer.invoke('pins'),
    setPin: (threadId, pinned) => ipcRenderer.invoke('set-pin', threadId, pinned),
    connect: options => ipcRenderer.invoke('connect', options),
    chooseKey: () => ipcRenderer.invoke('choose-key'),
    rpc: (method, params, context) => ipcRenderer.invoke('rpc', method, params, context),
    log: (event, details) => ipcRenderer.send('diagnostic', event, details),
    respond: (id, result) => ipcRenderer.invoke('respond', id, result),
    onShortcutProposal: callback => { ipcRenderer.on('shortcut-proposal', (_event, proposal) => callback(proposal)); },
    answerShortcut: (id, approved) => ipcRenderer.send('answer-shortcut', id, approved),
    onNotification: callback => {
      const listener = (_event, message) => callback(message);
      ipcRenderer.on('notification', listener);
      return () => ipcRenderer.removeListener('notification', listener);
    }
  };
}
contextBridge.exposeInMainWorld('agent', {
  ...machineBridge(),
  updateMachine: change => transport.invoke('update-machine', change),
  forMachine(id) {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw new Error('Invalid machine.');
    return machineBridge(id + ':');
  }
});
