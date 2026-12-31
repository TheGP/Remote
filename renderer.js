/* global marked, DOMPurify */
const controls = new Map([...document.querySelectorAll('[id]')].map(element => [element.id, element]));
const $ = id => controls.get(id);
const machineId = window.frameElement?.dataset.machine || 'primary';
const api = window.agent || window.parent?.agent?.forMachine(machineId);
let machineView;
const agents = { available: [] };
const newChatHistory = new Map();
let automaticNewChatModel = null;
const projects = { data: [], selected: null, expanded: new Set(), cursors: new Map(), collapsed: new Set(), generation: 0 };
const preferences = { theme: 'system', startupProjects: {}, conversationStates: {}, threadOrders: {}, threadOrderCutoffs: {} };
const imageLoads = new Map();
const linkContexts = new WeakMap();
const codexThreadLink = /^codex:\/\/threads\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i;
const safeMessageLink = new RegExp(codexThreadLink.source + '|' + /^(?:(?:https?|file):|[a-z]:[\\/]|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/.source, 'i');
const completionSound = { audio: null, lastAt: -Infinity };
const messageDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const schedules = { tasks: [], generation: 0, sendingNow: new Set() };
const drafts = { target: null, nextTarget: null, revision: null, snapshot: null, images: [], suspended: false, restoring: false, pending: new Map(), dirty: false, timer: null, autosave: null, indicators: null, syncedRevision: null };
const composerAutosaveDelay = 3000;
const editorDrafts = new Map();
const composerSends = new Map();
const unconfirmedDrafts = new Map();
const workflows = new Map(), workflowResults = new Map();
let workflowAccessRevision = 0;
const composerSend = () => state.thread ? composerSends.get(queueKey(state.thread.id)) : state.sendOperation;
const composerSending = () => Boolean(composerSend());
const resending = () => composerSend()?.edit;
const threadErrors = new Map(), providerErrors = new Map(), draftErrors = new Map();
let visibleError;
const timelineView = { following: true, reading: null, height: 0 };
let previousTimelineTop = 0, previousTimelineSelection = null;
const recentTimelines = new Map();
// The chat a phone had open when its connection closed. Coming back to the app shows it as it was and adds only what is new.
let heldTimeline = null;
const olderTurnLimit = 25, olderTurnPreloadDistance = 160, savedTurnLimit = 8, handoffTurnLimit = 8;
// A phone shows the newest messages first and asks for older ones in small steps, because a few turns can be megabytes.
const initialTurnLimit = api?.mobile ? 2 : 8, olderTurnStep = api?.mobile ? 8 : olderTurnLimit;
const savedChatLimit = api?.mobile ? 60 : 24;
const cachedTimelineLimit = api?.mobile ? 12 : 4, historyRefreshPageLimit = 4;
const pinnedMessages = { saving: false, jumping: null };
const conversationSync = { paths: {}, pathsMachine: null, status: null, statusOptions: null, refreshing: false, again: false, ownership: new Map(), historyEnabled: false };
const observedTurns = new Map();
const pinIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 9V3H8v6l-3 3v2h14v-2l-3-3M12 14v7"/></svg>';
for (let hours = 1; hours < 24; hours++) $('send-time').add(new Option(`${hours} hour${hours === 1 ? '' : 's'}`, String(hours)));
for (let days = 1; days <= 7; days++) $('send-time').add(new Option(`${days} day${days === 1 ? '' : 's'}`, String(days * 24)));
const repeatLabels = new Map([...$('send-time').options].slice(1).map(option => [Number(option.value), 'Every ' + option.text.replace(/^1 /, '')]));
for (const [hours, label] of repeatLabels) {
  $('send-repeat').add(new Option(label, String(hours)));
  $('scheduled-repeat').add(new Option(label, String(hours)));
}
const canRepeat = () => !api.mobile || state.options?.recurringSchedules === true;
function setSendTime(hours = 0, repeatHours = 0) {
  $('send-time').value = String(hours);
  $('send-repeat').hidden = !canRepeat() || !Number($('send-time').value);
  $('send-repeat').value = $('send-repeat').hidden ? '0' : String(repeatHours);
}
const threadDrag = { source: null, marker: null, renderPending: false, indicatorsPending: false, pending: new Set(), orderPending: new Map(), type: 'application/x-remote-codex-thread' };
let threadPress = null, disclosurePress = null, pendingThreadSelection = null, threadLookup = null, threadNavigation = 0;
const projectDrag = { source: null, pending: null, type: 'application/x-remote-codex-project' };
const queueDrag = { source: null, type: 'application/x-remote-codex-queue' };
const usage = { threads: new Map(), totals: new Map(), totalReads: new Map(), account: null, reading: null, generation: 0, updatedAt: 0, error: null, timer: null, model: null };
const state = { owned: new Set(), resuming: new Map(), writerConflicts: new Set(), completions: new Map(), unread: new Set(), manualUnread: null, queues: new Map(), nativeQueues: new Map(), dispatching: new Set(), finished: new Set(), names: new Map(), titling: new Map(), newThreads: new Set(), titleTask: Promise.resolve(), titleRetries: new Map(), images: [], connected: false, connecting: false, threads: [], pinnedIds: new Set(), pinnedThreads: new Map(), failedPins: new Set(), pinning: new Set(), thread: null, threadCursor: null, turnCursor: null, active: new Map(), items: new Map(), requests: new Map(), requestCards: new Map(), models: [], loading: false, historyLoadFailed: false, sending: false, selection: 0, historyEvents: null, listGeneration: 0, folderPath: null, folderGeneration: 0 };
const slash = { index: 0, matches: [], dismissed: null, skills: [], cwd: null, loading: false, generation: 0, skillOnly: false };
const modes = { plan: false, catalog: [], threads: new Map() };
const reasoning = { scope: null, model: null, choices: new Map(), draftBase: null, draftEffort: null };
const compacting = new Map();
const interruptions = new Map();
const slashCommands = [
  { name: 'new', description: 'Start a new conversation' },
  { name: 'model', description: 'Choose a model' },
  { name: 'reasoning', description: 'Choose reasoning effort' },
  { name: 'permissions', description: 'Change access and approvals' },
  { name: 'plan', description: 'Toggle Plan mode' },
  { name: 'review', description: 'Review uncommitted changes' },
  { name: 'compact', description: 'Compact conversation context' },
  { name: 'skills', description: 'Browse installed skills' },
  { name: 'init', description: 'Create project instructions in AGENTS.md' },
  { name: 'project', description: 'Choose a project folder' },
  { name: 'rename', description: 'Rename this conversation' },
  { name: 'status', description: 'Show conversation settings' },
  { name: 'mcp', description: 'Show MCP servers and tools' }
];

const identityProvider = value => /^agent:([a-z][a-z0-9-]*):/.exec(value || '')?.[1] || 'codex';
const threadProvider = thread => thread?.provider || identityProvider(thread?.id);
const handoffAgents = new Set(['codex', 'claude', 'zcode']);
const switchingAgent = () => Boolean(state.thread && agents.handoff?.id === state.thread.id);
const selectedProvider = () => switchingAgent() ? agents.handoff.provider : state.thread ? threadProvider(state.thread) : identityProvider($('model').value);
let handoffs;
function sessionLinks() {
  const key = accessKey() + ':handoffs:v1';
  if (handoffs?.key !== key) {
    let index;
    try { index = handoffIndex(JSON.parse(localStorage.getItem(key) || '[]')); }
    catch { index = new Map(); }
    handoffs = { key, index };
  }
  return handoffs;
}
function activeHandoff(id) {
  const group = sessionLinks().index.get(id);
  return group?.parts.at(-1).id === id ? group : null;
}
function saveHandoff(links, group) {
  const groups = new Set(links.index.values());
  for (const part of group.parts) groups.delete(links.index.get(part.id));
  groups.add(group);
  links.index = handoffIndex(groups);
  if (links === handoffs) machineView?.relink(group.parts);
  localStorage.setItem(links.key, JSON.stringify([...groups]));
}
function readTimelinePage(params, context) {
  const group = activeHandoff(params.threadId);
  const options = state.options;
  const read = query => {
    if (options !== state.options) throw new Error('Connection changed while loading history.');
    return rpc('thread/turns/list', query, false, undefined, context);
  };
  return group ? handoffPage(group, params, read) : read(params);
}
function handoffBusy(id) {
  return turnBlocksSend(id) || state.dispatching.has(queueKey(id)) || state.queues.get(queueKey(id))?.messages.length ||
    state.nativeQueues.get(id)?.items.length || workflows.has(id) || scheduledFor(id).length;
}
async function sendHandoff(message, provider, sameConnection) {
  const source = message.thread, links = sessionLinks(), group = activeHandoff(source.id);
  if (!group && links.index.has(source.id)) throw new Error('Use the latest linked conversation to switch agents.');
  const parts = group?.parts || [{ id: source.id, provider: threadProvider(source) }];
  const previous = parts.findLast(part => part.provider === provider);
  function checkReady() {
    if (!sameConnection()) throw new Error('Connection changed. Try switching agents again.');
    if (handoffBusy(source.id) || previous && (handoffBusy(previous.id) || composerSends.has(queueKey(previous.id)))) {
      throw new Error('Finish running, queued and scheduled work before switching agents.');
    }
  }
  checkReady();
  const query = { threadId: source.id, limit: handoffTurnLimit, sortDirection: 'desc', itemsView: 'full' };
  const history = await readTimelinePage(query);
  const latest = history.data[0];
  checkReady();
  if (!latest?.id || latest.historic || latest.status === 'inProgress') throw new Error('Wait for the current conversation to finish loading before switching agents.');
  const name = titleOf(source);
  const context = handoffText(history.data.slice(0, handoffTurnLimit), threadProvider(source), name);
  const result = previous ? await rpc('thread/resume', { threadId: previous.id, excludeTurns: true })
    : await rpc('thread/start', { provider, cwd: source.cwd, historyMode: 'paginated', ...message.access,
      ...(provider === 'codex' && { serviceTier: null }), ...(message.model && { model: message.model }) });
  checkReady();
  const target = result.thread;
  if (!target?.id || threadProvider(target) !== provider || target.cwd !== source.cwd || target.status?.type === 'active' || result.queuedMessageCount || previous && target.id !== previous.id) {
    throw new Error('Could not switch to an idle session in the same project.');
  }
  if (previous) {
    const page = await rpc('thread/turns/list', { ...query, threadId: target.id, limit: 1 });
    checkReady();
    if (page.data[0]?.id !== previous.through || page.data[0].status === 'inProgress') throw new Error('The previous agent session changed separately. Check its history before switching back.');
  }
  const token = crypto.randomUUID();
  target.model = message.model && message.model !== defaultModelFor(provider) ? message.model : result.model || target.model;
  target.projectId ||= source.projectId;
  const next = { name, parts: [...parts.slice(0, -1), { ...parts.at(-1), through: latest.id }, { id: target.id, provider, token }] };
  state.owned.add(target.id);
  const turn = await submitMessage({ ...message, thread: target, handoff: true, input: withHandoff(message.input, token, context) }, false, true);
  try { saveHandoff(links, next); }
  catch { showError('Message sent. The session link could not be saved for restart.', { threadId: target.id }); }
  if (sameConnection()) {
    recentTimelines.delete(target.id);
    state.threads = [target, ...state.threads.filter(row => row.id !== target.id)];
    renderThreads();
  }
  return { target, turn };
}
const conversationRoot = id => activeHandoff(id)?.parts[0].id || id;
const agentMetadata = provider => state.options?.agents?.find(agent => agent.id === provider) || agents.available.find(agent => agent.id === provider) || (state.options?.agent?.id === provider ? state.options.agent : null);
const agentName = (provider = selectedProvider()) => agentMetadata(provider)?.name || (provider === 'codex' ? 'Codex' : provider);
const defaultModelFor = provider => agentMetadata(provider)?.defaultModel ?? (provider === 'codex' ? '' : `agent:${provider}:model:`);
function modelUnavailable(model = $('model').value, provider = selectedProvider()) {
  const option = [...$('model').options].find(option => option.value === model);
  const agent = agentMetadata(provider);
  return !option || option.dataset.unavailable === 'true' || Boolean(model && identityProvider(model) !== provider) || agent?.connected === false || agent?.enabled === false || agent?.available === false;
}
const supports = (method, provider = selectedProvider()) => !agentMetadata(provider)?.methods || agentMetadata(provider).methods.includes(method);
const supportsAny = method => (state.options?.agents || agents.available).some(agent => supports(method, agent.id)) || (!(state.options?.agents || agents.available).length && supports(method));
const catalogMethods = new Set(['model/list', 'collaborationMode/list', 'thread/list', 'project/list']);
function rpc(method, params = {}, repairReasoning = false, signal, context) {
  const aggregate = catalogMethods.has(method) && !params.provider && !params.projectId && !params.threadId;
  const provider = params.provider || (params.threadId ? identityProvider(params.threadId) : params.model ? identityProvider(params.model) : params.projectId ? identityProvider(params.projectId) : selectedProvider());
  if (!aggregate && !['thread/archive', 'thread/unarchive'].includes(method) && !supports(method, provider)) return Promise.reject(new Error(`${agentName(provider)} does not support ${method}.`));
  return api.rpc(method, params, aggregate ? context : { ...context, provider, ...(repairReasoning ? { repairReasoning: true } : {}), ...(signal && { signal }) });
}
function reportProviderErrors(errors = [], kind, providers = []) {
  const grouped = new Map();
  for (const { provider, message } of errors) {
    if (!grouped.has(provider)) grouped.set(provider, new Set());
    grouped.get(provider).add(message);
  }
  for (const provider of providers) if (!grouped.has(provider)) clearProviderError(provider, kind);
  for (const [provider, messages] of grouped) {
    const text = [...messages].map(message => provider ? `${agentName(provider)}: ${message}` : message).join('\n');
    if (!provider || providerErrors.get(provider)?.get(kind)?.raw !== text) showError(text, { provider, kind });
  }
}
async function refreshAgentCatalogs() {
  const generation = agents.generation = (agents.generation || 0) + 1, options = state.options;
  const results = await Promise.allSettled([rpc('model/list', { limit: 100 }), supportsAny('collaborationMode/list') ? rpc('collaborationMode/list') : Promise.resolve({ data: [] })]);
  if (options !== state.options || generation !== agents.generation) return;
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') { showError(result.reason); continue; }
    const previous = index === 0 ? state.models : modes.catalog;
    const failed = new Set([
      ...(result.value.errors || []).map(error => error.provider),
      ...(state.options?.agents || []).filter(agent => agent.connected === false).map(agent => agent.id)
    ]);
    const data = [...result.value.data, ...previous.filter(entry => failed.has(entry.provider || identityProvider(entry.model)))];
    if (index === 0) state.models = data; else modes.catalog = data;
    reportProviderErrors(result.value.errors, index === 0 ? 'model/list' : 'collaborationMode/list', result.value.providers ?? result.value.data.map(entry => entry.provider || identityProvider(entry.model)));
  }
  renderModels();
}
function syncComposerAgent() {
  const provider = selectedProvider(), owner = threadProvider(state.thread);
  for (const option of $('model').options) {
    const id = identityProvider(option.value);
    const unsupported = state.thread && id !== owner && (api.mobile || !handoffAgents.has(owner) || !handoffAgents.has(id));
    option.disabled = option.dataset.unavailable === 'true' || unsupported || agentMetadata(id)?.connected === false;
  }
  if (state.thread && identityProvider($('model').value) !== provider) $('model').value = defaultModelFor(provider);
  const changedProvider = agents.current !== provider;
  const usageModel = provider === 'zcode' ? $('model').value : null;
  if (changedProvider) {
    agents.current = provider;
    renderScopedError();
    slash.generation++; slash.skills = []; slash.cwd = null; slash.loading = false; hideSlash();
    if ($('usage-panel').matches(':popover-open')) $('usage-panel').hidePopover();
  }
  if (changedProvider || usage.model !== usageModel) {
    usage.model = usageModel;
    usage.generation++; usage.account = null; usage.reading = null; usage.error = null; usage.updatedAt = 0;
    if (state.connected && !state.connecting) refreshUsage();
  }
  connectionLabels();
}
function renderModels() {
  const previous = $('model').value;
  const available = (state.options?.agents || agents.available).filter(agent => agent.available !== false && (agent.enabled !== false && agent.connected !== false || agent.id === selectedProvider()));
  if (!available.length) available.push({ id: 'codex', name: 'Codex' });
  $('model').replaceChildren();
  for (const agent of available) {
    const group = document.createElement('optgroup'); group.label = agent.name;
    group.append(new Option(available.length > 1 ? `${agent.name} default` : isLocal() ? 'Local default model' : 'Server default model', defaultModelFor(agent.id)));
    for (const model of state.models.filter(model => (model.provider || identityProvider(model.model)) === agent.id)) group.append(new Option(model.displayName || model.nativeModel || model.model, model.model));
    $('model').append(group);
  }
  if (previous || [...$('model').options].some(option => option.value === previous)) selectSavedModel(previous);
  syncComposerAgent(); updateEfforts({ preserveDraft: $('model').value === previous }); updateBusy();
}
function selectSavedModel(model) {
  if (![...$('model').options].some(option => option.value === model)) {
    const option = new Option(`${agentName(identityProvider(model))} · saved model unavailable`, model);
    option.dataset.unavailable = 'true'; option.disabled = true;
    $('model').append(option);
  }
  $('model').value = model;
}
function trace(event, details) { try { api.log?.(event, details); } catch {} }
function composerTarget() { return { machine: accessKey(), kind: 'composer', threadId: state.thread?.id || null, cwd: state.thread?.cwd || $('workspace').value.trim(), projectId: state.thread?.projectId || projects.selected || null }; }
const composerExpected = saved => Object.fromEntries(['text', 'hours', 'repeatHours', 'model', 'effort', 'explicitDefault', 'inheritEffort', 'mode', 'access'].map(key => [key, saved?.[key] ?? null]));
function composerSnapshot() {
  const draftEffort = state.thread ? null : reasoning.draftEffort;
  return { text: $('prompt').value, hours: Number($('send-time').value), repeatHours: Number($('send-repeat').value), model: $('model').value,
    effort: draftEffort ?? $('effort').value, explicitDefault: draftEffort === '', inheritEffort: !state.thread && draftEffort === null,
    mode: modes.plan ? 'plan' : 'default', access: $('permissions').value };
}
function savedDraftEffort(saved, threadId) {
  if (saved?.inheritEffort === true || typeof saved?.effort !== 'string') return null;
  return threadId || saved.effort || saved.explicitDefault === true ? saved.effort : null;
}
function scheduleComposerDraft() {
  if (!api.saveDraft || !drafts.target || drafts.suspended || drafts.restoring || composerSending() || state.loading) return;
  drafts.dirty = true;
  clearTimeout(drafts.timer);
  drafts.timer = setTimeout(() => saveComposerDraft(true), composerAutosaveDelay);
}
function saveComposerDraft(deferred = false) {
  clearTimeout(drafts.timer); drafts.timer = null;
  if (!api.saveDraft || !drafts.target || drafts.suspended || drafts.restoring || composerSending() || state.loading) return false;
  const pending = drafts.autosave;
  if (deferred && pending) return false;
  const snapshot = composerSnapshot(), images = state.images.filter(image => image.url);
  const changedImages = images.length !== drafts.images.length || images.some((image, index) => image !== drafts.images[index]?.image || image.url !== drafts.images[index]?.url);
  if (!pending && !changedImages && drafts.snapshot && Object.keys(snapshot).every(key => snapshot[key] === drafts.snapshot[key])) {
    const recheckSync = deferred && drafts.dirty && drafts.syncedRevision !== conversationSync.status?.draftRevision;
    drafts.dirty = false;
    if (recheckSync && conversationSync.status?.draftRevision != null) refreshConversationSync().catch(showError);
    return true;
  }
  const { target, expected, nextTarget } = drafts;
  const patch = { ...snapshot, ...(changedImages || pending?.hasImages || nextTarget ? { images } : {}) };
  const saved = revision => {
    if (revision !== drafts.revision) drafts.recoveredTurnId = null;
    drafts.revision = revision ?? null;
    drafts.expected = composerExpected(snapshot.text || images.length ? snapshot : null);
    drafts.snapshot = snapshot;
    drafts.images = images.map(image => ({ image, url: image.url }));
    const current = composerSnapshot();
    drafts.dirty = Object.keys(snapshot).some(key => snapshot[key] !== current[key]);
    if (!drafts.dirty) cacheDraftIndicator(target, Boolean(snapshot.text.trim() || images.length));
  };
  const failed = error => {
    drafts.dirty = true;
    trace('draft.save.failed', { threadId: target.threadId, error: error.message });
    showError(`Could not save unsent draft: ${error.message}`);
  };
  // Allocate and save together because sync can add drafts after the provider switch.
  if (nextTarget) {
    if (!snapshot.text && !images.length) {
      drafts.snapshot = snapshot;
      drafts.images = [];
      drafts.dirty = false;
      return true;
    }
    try {
      const created = api.saveNewPrompt(nextTarget, patch);
      drafts.target = created.target;
      drafts.nextTarget = null;
      saved(created.revision);
      return true;
    } catch (error) { failed(error); return false; }
  }
  if (deferred && api.autosaveDraft) {
    const request = { id: crypto.randomUUID(), hasImages: Boolean(patch.images) };
    drafts.autosave = request;
    api.autosaveDraft(target, patch, expected, request.id).then(revision => {
      if (drafts.autosave !== request) return;
      drafts.autosave = null;
      saved(revision);
      if (drafts.dirty && !drafts.timer) scheduleComposerDraft();
    }, error => {
      if (drafts.autosave !== request) return;
      drafts.autosave = null; failed(error);
    });
    return false;
  }
  drafts.autosave = null;
  try {
    saved(api.saveDraft(target, patch, expected, pending?.id));
    return true;
  } catch (error) { failed(error); return false; }
}
const editorDraftKey = target => JSON.stringify([target.machine, target.kind, target.threadId, target.itemId]);
function clearDraft(target, expected = target && editorDrafts.get(editorDraftKey(target))?.expected, writeId) {
  if (!target) return;
  const key = editorDraftKey(target);
  if (target.kind === 'edit-message') editorDrafts.delete(key);
  if (!api.clearDraft) return;
  try { api.clearDraft(target, expected, writeId); editorDrafts.delete(key); cacheDraftIndicator(target, false); } catch (error) { showError(`Could not clear saved draft: ${error.message}`); }
}
function cacheDraftIndicator(target, pending) {
  if (target?.kind !== 'composer' || !target.threadId) return;
  const key = target.machine + ':' + target.threadId;
  if (drafts.indicators?.machine === target.machine) drafts.indicators.localChanges.add(target.threadId);
  if (drafts.pending.get(key) === pending) return;
  drafts.pending.set(key, pending); if (target.machine === accessKey()) renderThreadIndicators(target.threadId);
}
function editorTarget(kind, thread, itemId) { return { machine: accessKey(), kind, threadId: thread.id, cwd: thread.cwd, projectId: thread.projectId || null, itemId }; }
function editorText(target, text) {
  const key = editorDraftKey(target);
  const previous = editorDrafts.get(key);
  if (previous?.unsaved) return previous.unsaved.text;
  try {
    const saved = api.draft?.(target);
    editorDrafts.set(key, { fallback: text, expected: { text: saved?.text ?? null, ...(target.kind === 'edit-schedule' ? { runAt: saved?.runAt ?? null, repeatHours: saved?.repeatHours ?? null } : {}) } });
    return saved?.text ?? text;
  } catch (error) { showError(`Could not restore editor draft: ${error.message}`); return text; }
}
function saveEditorDraft(target, text, settings = {}, writeId) {
  if (!target || !api.saveDraft) return;
  const key = editorDraftKey(target), previous = editorDrafts.get(key);
  try {
    api.saveDraft(target, { text, ...settings }, previous?.expected, writeId);
    editorDrafts.set(key, { fallback: previous?.fallback ?? text, expected: { text, ...settings } });
    return true;
  } catch (error) {
    if (target.kind === 'edit-message') editorDrafts.set(key, { ...previous, unsaved: { target, text, error: error.message } });
    else showError(`Could not save editor draft: ${error.message}`);
  }
}
function refreshEditorDrafts(before) {
  const editors = [[!$('edit-message-form').hidden && !resending(), 'edited-message', state.messageEdit], [$('edit-queue-dialog').open, 'queued-text', state.queueEdit], [$('edit-schedule-dialog').open, 'scheduled-text', schedules.editing]];
  for (const [open, input, editor] of editors) {
    if (!open || !editor?.draftTarget || editor.saving) continue;
    const key = editorDraftKey(editor.draftTarget), previous = editorDrafts.get(key);
    const inline = input === 'edited-message';
    if (!previous || previous.unsaved || !before.has(key) || !inline && previous !== before.get(key)) continue;
    const control = $(input);
    if (inline && (editor.autosave || control.value !== editor.draftText)) {
      editor.refreshDraft = true; continue;
    }
    editor.refreshDraft = false;
    const saved = api.draft(editor.draftTarget);
    const value = inline && saved?.text === editor.displayedText ? previous.fallback : saved?.text ?? previous.fallback;
    if (control.value !== value) {
      const { selectionStart, selectionEnd, selectionDirection, scrollTop } = control;
      control.value = value; control.setSelectionRange(Math.min(selectionStart, value.length), Math.min(selectionEnd, value.length), selectionDirection); control.scrollTop = scrollTop;
    }
    if (inline) editor.draftText = control.value;
    const expected = { text: saved?.text ?? null };
    if (editor.draftTarget.kind === 'edit-schedule') {
      $('scheduled-time').value = saved?.runAt ?? editor.time;
      $('scheduled-repeat').value = String(saved?.repeatHours ?? editor.task.repeatHours ?? 0);
      expected.runAt = saved?.runAt ?? null;
      expected.repeatHours = saved?.repeatHours ?? null;
    }
    editorDrafts.set(key, { fallback: previous.fallback, expected });
  }
}
const newDraftKey = (target, provider = selectedProvider()) => JSON.stringify([target.machine, target.cwd, target.projectId, provider]);
const pendingDraftKey = (threadId, turnId, machine = accessKey()) => JSON.stringify([machine, threadId, turnId]);
function reopenPendingDraft(entry) {
  entry.reopened = true;
  if (identityProvider(entry.target.threadId) === 'zcode') entry.verifyPrompt = true;
  return entry;
}
function pendingQueueDraft(message) {
  return { turnId: message.pendingTurnId, previousTurnId: message.previousTurnId, historyEpoch: message.pendingHistoryEpoch,
    sourceCommandId: message.pendingCommandId, attachmentCount: message.images.length, text: message.text, message };
}
function readComposerDraft(target) {
  if (!api.composerDraft || !target.threadId) return api.draft(target);
  const { draft, turns: held } = api.composerDraft(target);
  const turns = [...held];
  for (const message of state.queues.get(target.machine + ':' + target.threadId)?.messages || []) {
    if (message.pendingTurnId) turns.push(pendingQueueDraft(message));
  }
  for (const turn of turns) {
    const key = pendingDraftKey(target.threadId, turn.turnId, target.machine);
    if (!unconfirmedDrafts.has(key)) unconfirmedDrafts.set(key, reopenPendingDraft({ ...turn, target }));
  }
  return draft;
}
const recordedPrompt = turn => turn.status === 'completed' || turn.items?.some(item => item.type === 'userMessage');
const matchesTurnCommand = (sent, event) => !sent.sourceCommandId || sent.sourceCommandId === event.sourceCommandId;
function unrecordedTurn(started, operation) {
  if (!started?.id || started.status === 'queued' || recordedPrompt(started)) return null;
  if (operation.promptTurn?.id === started.id && matchesTurnCommand(started, operation.promptTurn)) return null;
  const latest = operation.finishedTurn?.id === started.id ? operation.finishedTurn : started;
  if (!matchesTurnCommand(started, latest)) return { ...started, status: 'interrupted' };
  return recordedPrompt(latest) ? null : latest;
}
function consumeSentDraft(target, revision, operation, message) {
  const started = unrecordedTurn(operation.startedTurn, operation);
  if (!api.settleDraft || !revision || !started) return api.consumeDraft(target, revision);
  const recovery = { previousTurnId: operation.previousTurnId, historyEpoch: started.historyEpoch, sourceCommandId: started.sourceCommandId, speed: message.speed, legacySpeed: message.legacySpeed,
    skills: message.input.filter(part => part.type === 'skill') };
  const interrupted = isTerminalTurn(started);
  if (interrupted && identityProvider(target.threadId) !== 'codex') return false;
  if (!api.consumeDraft(target, revision, started.id, recovery)) return false;
  if (interrupted && !editorForTurn(target, started.id)) {
    api.settleDraft(target, started.id, 'restore');
    return false;
  }
  unconfirmedDrafts.set(pendingDraftKey(target.threadId, started.id, target.machine), { target, turnId: started.id, ...recovery, text: message.text, attachmentCount: message.images?.length });
  if (interrupted) settleSentDraft(target.threadId, started);
  return true;
}
function reopenedDrafts(threadId) {
  return [...unconfirmedDrafts.values()].filter(entry =>
    entry.reopened && !entry.saving && entry.target.threadId === threadId && entry.target.machine === accessKey());
}
let draftRefreshAfterLoad = null;
function refreshReopenedDrafts(threadId, completedTurn) {
  if (state.thread?.id !== threadId || !state.connected || (!completedTurn && !reopenedDrafts(threadId).length)) return;
  if (openingConversation()) {
    if (completedTurn) threadLookup.refresh = { threadId, completedTurn };
    return;
  }
  if (state.loading) {
    if (completedTurn || draftRefreshAfterLoad?.selection !== state.selection) draftRefreshAfterLoad = { selection: state.selection, completedTurn };
    return;
  }
  return openThread(state.thread, true, false, { recoverDrafts: true, completedTurn }).catch(threadErrorHandler(threadId));
}
function matchesDraftPrompt(entry, turn, prompt) {
  if (entry.sourceCommandId) return turn.sourceCommandId === entry.sourceCommandId;
  // Older drafts have no command ID. Text cannot identify an attachment.
  const text = entry.text?.trim();
  return !entry.attachmentCount && !prompt.attachmentCount && Boolean(text) && userPromptText(prompt) === text;
}
async function reconcileSentDrafts(thread, history, retried = false) {
  const selection = state.selection;
  if (!unconfirmedDrafts.size) return;
  // Draft recovery follows native cursors, even when the visible timeline spans agents.
  history = history.nativePage || history;
  const pending = new Map([...unconfirmedDrafts].filter(([, entry]) => entry.target.threadId === thread.id && entry.target.machine === accessKey()));
  if (!pending.size) return;
  // A reset can reuse an unconfirmed send's turn ID for a different prompt.
  const epoch = history.resetEpoch || pageHistoryEpoch(history);
  const needsPrompt = (entry, turn) => history.resetEpoch ||
    (entry.sourceCommandId && turn?.sourceCommandId && entry.sourceCommandId !== turn.sourceCommandId) ||
    (entry.historyEpoch && epoch ? entry.historyEpoch !== epoch : entry.verifyPrompt);
  for (const entry of pending.values()) {
    if (needsPrompt(entry) || (epoch && entry.reopened)) entry.verifyPrompt = true;
  }
  const current = () => {
    if (selection !== state.selection || !state.connected) return false;
    for (const [key, entry] of pending) if (entry.saving || unconfirmedDrafts.get(key) !== entry) pending.delete(key);
    return pending.size > 0;
  };
  const restart = async () => {
    if (retried || !current()) return;
    const latest = await readInitialTurns(thread.id, null, current);
    if (current()) return reconcileSentDrafts(thread, { ...latest, resetEpoch: pageHistoryEpoch(latest) || epoch }, true);
  };
  const seen = new Set();
  let page = history;
  while (current()) {
    const idle = ['idle', 'notLoaded'].includes(thread.status?.type) && !state.active.has(thread.id);
    for (const [key, entry] of pending) {
      let turn = page.data.find(row => row.id === entry.turnId);
      if (turn?.statusKnown === false || (turn?.historyStartRowId != null && needsPrompt(entry, turn))) {
        entry.verifyPrompt = true;
        turn = await readPromptTurn(entry.turnId, thread.id, current, page);
        if (!current()) return;
        if (turn === null) return restart();
        if (!turn || !pending.has(key)) { pending.delete(key); continue; }
      }
      if (turn) entry.verifyPrompt = Boolean(needsPrompt(entry, turn));
      if (turn && entry.verifyPrompt) {
        const prompt = historyPrompt(turn);
        if (prompt && matchesDraftPrompt(entry, turn, prompt)) entry.verifyPrompt = false;
        else if (prompt || isTerminalTurn(turn)) turn = { id: entry.turnId, status: 'interrupted' };
      }
      if (turn) settleSentDraft(thread.id, turn);
      else if (entry.reopened && idle) {
        if (page.nextCursor && !page.data.some(row => row.id === entry.previousTurnId)) continue;
        settleSentDraft(thread.id, { id: entry.turnId, status: 'interrupted' });
      }
      pending.delete(key);
    }
    if (!pending.size) return;
    const cursor = page.nextCursor;
    if (seen.has(cursor)) throw new Error('The agent repeated a history cursor while checking a pending message.');
    seen.add(cursor);
    // Older installs have no previous turn ID. Check headers without rendering older pages.
    const params = { threadId: thread.id, sortDirection: 'desc', limit: 50, cursor };
    page = await rpc('thread/turns/list', { ...params, itemsView: 'notLoaded' });
    if (!current()) return;
    if (historyReset(null, pageHistoryEpoch(page), epoch)) return restart();
    if (page.data.some(turn => {
      const entry = pending.get(pendingDraftKey(thread.id, turn.id));
      return entry && (turn.statusKnown === false || needsPrompt(entry, turn) || stopsQueue(turn.status));
    })) {
      page = await rpc('thread/turns/list', { ...params, itemsView: 'full' });
      if (historyReset(null, pageHistoryEpoch(page), epoch)) return restart();
    }
  }
}
function editorForTurn(target, turnId) {
  const editor = composerSends.get(target.machine + ':' + target.threadId)?.edit || state.messageEdit;
  if (editor?.turnId === turnId && editor.thread.id === target.threadId && editor.draftTarget.machine === target.machine) return editor;
}
async function settleSentDraft(threadId, turn, fromCompletion = false) {
  if (!unconfirmedDrafts.size) return;
  const key = pendingDraftKey(threadId, turn.id), pending = unconfirmedDrafts.get(key);
  if (!pending || pending.saving) return;
  const confirmed = recordedPrompt(turn);
  if (pending.verifyPrompt && (fromCompletion || confirmed)) return;
  if (!confirmed && (pending.confirmed || !isTerminalTurn(turn))) return;
  pending.confirmed = confirmed;
  const { target, turnId, message } = pending;
  const editor = !confirmed && !message && identityProvider(threadId) === 'codex' && editorForTurn(target, turnId);
  if (editor) {
    editor.interruptedTurn = turn;
    return;
  }
  pending.saving = true;
  try {
    if (message) {
      const queue = state.queues.get(queueKey(threadId));
      if (confirmed) queue.messages = queue.messages.filter(item => item !== message);
      else { delete message.pendingTurnId; delete message.previousTurnId; delete message.pendingHistoryEpoch; delete message.pendingCommandId; }
      unconfirmedDrafts.delete(key);
      await persistQueue(queue);
      return;
    }
    const visible = state.thread?.id === threadId;
    const busy = visible && (composerSending() || drafts.dirty || drafts.autosave || $('prompt').value || state.images.length);
    const queued = state.queues.get(queueKey(threadId))?.messages.some(message => message.recoveredTurnId === turnId);
    const saved = api.settleDraft(target, turnId, confirmed || queued ? 'confirm' : busy ? 'queue' : 'restore');
    if (saved) {
      const thread = visible ? state.thread : { id: threadId, cwd: target.cwd, projectId: target.projectId };
      const { text, images, model, effort, mode, recovery } = saved;
      const input = [...messageInput(text.trim(), images), ...(recovery?.skills || [])];
      await enqueueMessage({ draftId: crypto.randomUUID(), recoveredTurnId: turnId, machine: target.machine, thread,
        text, images, input, model, effort, mode, speed: recovery?.speed, legacySpeed: recovery?.legacySpeed, access: policy(saved.access || 'read-only') }, true, true);
      api.settleDraft(target, turnId, 'confirm');
    } else if (!confirmed && !queued) {
      cacheDraftIndicator(target, true);
      if (visible) { drafts.target = null; activateComposerDraft(); }
    }
    unconfirmedDrafts.delete(key);
  } catch (error) { pending.saving = false; showError(error, { threadId }); }
  finally {
    if (pending.temporaryId && (confirmed ? !fromCompletion : !unconfirmedDrafts.has(key))) {
      const temporary = state.items.get(pending.temporaryId);
      if (temporary && state.thread?.id === threadId) {
        restoreSuppressedPrompt(temporary);
        temporary.element.remove();
        state.items.delete(pending.temporaryId);
      }
      delete pending.temporaryId;
    }
  }
}
function activateComposerDraft(preview = false, chosen = null) {
  if (!api.draft || drafts.suspended || drafts.target) return;
  drafts.restoring = true;
  try {
    const base = composerTarget();
    const chat = chosen || !base.threadId && api.newChatDrafts?.(base, preview ? 'new-chat-preview' : undefined);
    const target = chat ? chat.target : base;
    drafts.nextTarget = null;
    const saved = chat ? chat.draft : preview ? api.draft(target, true) : readComposerDraft(target);
    drafts.target = target;
    drafts.revision = saved?.revision ?? null;
    drafts.recovery = saved?.recovery;
    drafts.recoveredTurnId = saved?.recoveredTurnId;
    if (!target.threadId) {
      const key = newDraftKey(target);
      if (draftErrors.has(key) || visibleError?.draftKey) renderScopedError(true);
    }
    drafts.syncedRevision = conversationSync.status?.draftRevision;
    drafts.expected = composerExpected(saved);
    if (saved) {
      $('prompt').value = saved.text; state.images = saved.images; setSendTime(saved.hours, saved.repeatHours);
      cacheDraftIndicator(target, Boolean(saved.text.trim() || saved.images.length));
      const hasContent = Boolean(saved.text || saved.images.length);
      if (!target.threadId && hasContent) automaticNewChatModel = null;
      const targetProvider = target.threadId ? selectedProvider() : target.projectId && hasContent ? identityProvider(target.projectId) : null;
      if (typeof saved.model === 'string' && (target.threadId || hasContent) && (!targetProvider || identityProvider(saved.model) === targetProvider)) {
        selectSavedModel(saved.model);
      } else if (targetProvider && identityProvider($('model').value) !== targetProvider) {
        selectSavedModel(defaultModelFor(targetProvider));
      }
      syncComposerAgent();
      const draftProvider = typeof saved.model === 'string' ? identityProvider(saved.model) : selectedProvider();
      const draftEffort = (target.threadId || hasContent) && draftProvider === selectedProvider() ? savedDraftEffort(saved, target.threadId) : null;
      updateEfforts({ draftEffort });
      if (saved.recovery?.speed && [...$('speed').options].some(option => option.value === saved.recovery.speed)) $('speed').value = saved.recovery.speed;
      if (['read-only', 'workspace-write', 'danger-full-access'].includes(saved.access)) $('permissions').value = saved.access;
      modes.plan = saved.mode === 'plan'; if (state.thread) modes.threads.set(state.thread.id, modes.plan);
    } else {
      $('prompt').value = ''; state.images = []; setSendTime();
      if (!target.threadId) updateEfforts({ draftEffort: null });
    }
    renderImages(); drafts.snapshot = composerSnapshot(); drafts.images = state.images.map(image => ({ image, url: image.url })); drafts.dirty = false;
  } catch (error) { showError(`Could not restore unsent draft: ${error.message}`); }
  finally { drafts.restoring = false; }
}
function changeDraftWorkspace() {
  if (state.thread || drafts.suspended) return;
  saveComposerDraft(); drafts.target = null; activateComposerDraft(); updateBusy();
}
function changeDraftProvider(projectId) {
  if (!drafts.target || !api.draft || !api.saveDraft || drafts.suspended) {
    projects.selected = projectId;
    return;
  }
  const model = $('model'), chosenModel = model.value;
  const previousModel = drafts.snapshot?.model ?? defaultModelFor(agents.current || 'codex');
  model.value = previousModel;
  if (!saveComposerDraft()) return;
  const source = drafts.target;
  const previous = { ...drafts };
  const restoreSource = () => {
    Object.assign(drafts, previous);
    model.value = previousModel;
    updateEfforts({ draftEffort: savedDraftEffort(previous.snapshot, source.threadId) });
    try { api.draft(source); } catch {}
  };
  model.value = chosenModel;
  try {
    drafts.nextTarget = null;
    if (source.projectId === projectId) {
      if (previous.nextTarget) {
        const draft = api.draft(source);
        drafts.target = null;
        activateComposerDraft(false, { target: source, draft });
        model.value = chosenModel;
      }
      projects.selected = projectId;
      return;
    }
    const base = { ...source, projectId, itemId: null };
    const { target, draft: destination } = api.newChatDrafts?.(base, 'choose-provider') ?? { target: base, draft: api.draft(base, true) };
    if (destination?.text || destination?.images.length) {
      const openDraft = window.confirm('Open the existing draft for the selected provider? Cancel switches models and keeps your current prompt.');
      const draft = openDraft && api.draft(target);
      if (openDraft && !draft) throw new Error('The selected draft is no longer available.');
      projects.selected = projectId;
      if (openDraft) {
        drafts.target = null;
        activateComposerDraft(false, { target, draft });
        model.value = chosenModel;
      } else {
        drafts.nextTarget = base;
        updateEfforts();
        drafts.snapshot = composerSnapshot();
      }
      return;
    }
    updateEfforts();
    Object.assign(drafts, { target, snapshot: null, expected: composerExpected(destination), images: [], syncedRevision: conversationSync.status?.draftRevision });
    if (!saveComposerDraft()) { restoreSource(); return; }
    projects.selected = projectId;
    if (drafts.snapshot.text || drafts.images.length) clearDraft(source, previous.expected);
  } catch (error) {
    restoreSource();
    showError(`Could not switch the draft’s provider: ${error.message}`);
  }
}
// Shows the last conversation from its saved copy, without waiting for the server.
async function openSavedThread() {
  const target = api.lastDraft?.(accessKey())?.target;
  if (target?.kind !== 'composer' || !target.threadId) return;
  const preview = state.sidebarPreview;
  const thread = sidebarThreads(null).get(target.threadId) || [...preview?.threads || [], ...preview?.pinned || []].find(row => row.id === target.threadId)
    || (await readOfflineHistory([accessKey(), target.threadId]).catch(() => null))?.thread;
  if (thread && !state.connected && !state.thread) await openThread(thread).catch(showError);
}
async function restoreLastDraft(preferredThread = null) {
  if (!api.lastDraft && !preferredThread) return;
  const options = state.options; const saved = api.lastDraft?.(accessKey());
  if (preferredThread && saved?.target.threadId !== preferredThread.id) {
    await openThread(state.threads.find(thread => thread.id === preferredThread.id) || state.pinnedThreads.get(preferredThread.id) || preferredThread);
    return;
  }
  if (saved?.target.threadId) {
    const selection = state.selection;
    const current = () => state.options === options && state.selection === selection;
    let thread = preferredThread;
    if (!thread) {
      try { ({ thread } = await readThreadMetadata(saved.target.threadId)); }
      catch (error) { if (current()) throw error; }
    }
    if (!current()) return;
    await openThread(thread);
    if (state.options !== options || state.thread?.id !== thread.id) return;
    if (saved.target.kind === 'edit-message') {
      const nativeEdit = supportsNativeEdit(state.thread);
      const legacyNativeDraft = nativeEdit && saved.target.itemId.startsWith(`agent:${threadProvider(state.thread)}:turn:`);
      const messagesInTurn = () => [...state.items.values()].filter(record => record.turnId === saved.target.itemId && record.item.type === 'userMessage');
      const find = () => nativeEdit ? state.items.get(saved.target.itemId) || messagesInTurn()[0] : messagesInTurn()[0];
      const selection = state.selection;
      while (!legacyNativeDraft && !find() && state.turnCursor) {
        const cursor = state.turnCursor;
        await $('older-turns').onclick();
        if (state.options !== options || state.selection !== selection) return;
        if (cursor === state.turnCursor) break;
      }
      if (state.options !== options || state.thread?.id !== thread.id) return;
      const record = find();
      if (record?.item.type === 'userMessage' && (!nativeEdit || !state.active.has(thread.id))) {
        if (!nativeEdit && openMessageEdit(record)) return;
        if (nativeEdit && record.item.canEdit === true) {
          if (record.item.id === saved.target.itemId && openMessageEdit(record)) return;
          // A page boundary can split a ZCode turn across pages.
          if (legacyNativeDraft && !state.turnCursor && messagesInTurn().length === 1 && api.moveDraft) {
            const target = editorTarget('edit-message', state.thread, record.item.id);
            if (!api.draft?.(target)) {
              api.moveDraft(saved.target, target);
              if (openMessageEdit(record)) return;
            }
          }
        }
      }
      if (nativeEdit && api.editDrafts) {
        showError('Your edit draft is saved. Right-click the conversation and choose Recover edit drafts.');
        return;
      }
      if (!$('prompt').value) { $('prompt').value = saved.draft.text; saveComposerDraft(); }
    } else if (saved.target.kind === 'edit-queue') {
      const queue = state.queues.get(queueKey(thread.id)); const message = queue?.messages.find(message => message.draftId === saved.target.itemId);
      if (message) editQueuedMessage(queue, message);
      else if (!$('prompt').value) { $('prompt').value = saved.draft.text; saveComposerDraft(); }
    } else if (saved.target.kind === 'edit-schedule') {
      const task = schedules.tasks.find(task => task.id === saved.target.itemId && task.status === 'pending');
      if (task) await openScheduledEdit(task);
      else if (!$('prompt').value) { $('prompt').value = saved.draft.text; saveComposerDraft(); }
    }
  } else {
    if (saved) projects.selected = saved.target.projectId;
    resetThread(saved?.target.cwd, saved?.target.projectId ? identityProvider(saved.target.projectId) : undefined);
  }
}
const titleOf = thread => activeHandoff(thread.id)?.name || state.names.get(thread.id) || rawThreadTitle(thread);
const displayedTitle = thread => titleWithIcons(titleOf(thread));
const isLocal = () => state.options?.mode === 'local';
const canUseOffline = () => state.options?.mode === 'ssh';
const connectedStatus = () => isLocal() ? 'Connected locally' : 'Connected via SSH';

function applyTheme(value) {
  const theme = [...$('theme-select').options].some(option => option.value === value) ? value : 'system';
  document.documentElement.dataset.theme = theme; $('theme-select').value = theme;
}
async function savePreferences(patch, shortcutRevision) {
  const markers = preferences.conversationStates;
  const orders = preferences.threadOrders;
  const cutoffs = preferences.threadOrderCutoffs;
  const saved = await api.savePreferences(patch, shortcutRevision);
  const messagePins = preferences.messagePins, shortcuts = preferences.shortcuts;
  Object.assign(preferences, saved);
  preferences.conversationStates = markers;
  preferences.threadOrders = orders;
  preferences.threadOrderCutoffs = cutoffs;
  preferences.messagePins = messagePins;
  if (shortcuts !== preferences.shortcuts && JSON.stringify(shortcuts) !== JSON.stringify(preferences.shortcuts)) renderShortcuts();
  renderShortcutSaveStatus(saved.shortcutMoveQueued);
}
$('theme-select').onchange = async () => {
  const theme = $('theme-select').value; const previous = document.documentElement.dataset.theme || 'system';
  applyTheme(theme);
  try { await savePreferences({ theme }); }
  catch (error) { if (document.documentElement.dataset.theme === theme) applyTheme(previous); showError(error); }
};
// Each device keeps its own choice, so the app stores it and not the preferences.
let logo = 'classic';
async function showLogo(choice) {
  if (!api.logo) return;
  const control = $('logo-select');
  control.disabled = true;
  try { logo = await api.logo(choice); }
  catch (error) { showError(error); }
  finally { control.value = logo; control.disabled = false; }
}
$('logo-select').onchange = () => showLogo($('logo-select').value);
$('file-opener').onchange = async () => {
  const control = $('file-opener'); const previous = preferences.fileOpener || 'vscode';
  control.disabled = true;
  try { await savePreferences({ fileOpener: control.value }); }
  catch (error) { control.value = previous; showError(error); }
  finally { control.disabled = false; }
};
$('zcode-auto-reset').onchange = async () => {
  const control = $('zcode-auto-reset'), machine = accessKey();
  control.disabled = true;
  try {
    const enabled = await api.setZCodeAutoReset(machine, control.checked);
    (preferences.zcodeAutoReset ||= {})[machine] = { enabled };
  } catch (error) { $('settings-error').textContent = error.message; }
  finally {
    control.checked = preferences.zcodeAutoReset?.[accessKey()]?.enabled === true;
    control.disabled = false;
  }
};
$('skip-test-diffs').onchange = async () => {
  const control = $('skip-test-diffs'); const previous = preferences.skipTestDiffs !== false;
  control.disabled = true;
  try { await savePreferences({ skipTestDiffs: control.checked }); }
  catch (error) { control.checked = previous; showError(error); }
  finally { control.disabled = false; }
};
function chimeIfFinished(id, sent, workContinues) {
  const queue = state.queues.get(queueKey(id)), native = state.nativeQueues.get(id);
  if (workflows.has(id) || (workContinues ?? (native?.autoDrain && native.items.length))) return;
  if (queue && !queue.paused && queue.messages.some(message => message !== sent)) return;
  playCompletionSound();
}
function playCompletionSound(preview = false) {
  const clock = machineView?.soundClock ?? completionSound;
  const now = machineView ? window.parent.performance.now() : performance.now();
  if (!preview && (preferences.completionSound === false || now - clock.lastAt < 3000)) return;
  const volume = Number($('completion-volume').value) / 100;
  if (!volume) return;
  const failed = error => {
    trace('completion-sound.failed', { phase: preview ? 'preview' : 'completion', error: error.message });
    if (preview) showError(`Could not play sound: ${error.message}`);
  };
  try {
    if (!completionSound.audio) {
      completionSound.audio = new Audio('assets/completion.wav');
      completionSound.audio.onended = () => trace('completion-sound.ended');
    }
    const audio = completionSound.audio; audio.volume = volume; audio.pause(); audio.currentTime = 0;
    clock.lastAt = now;
    return audio.play().then(() => trace('completion-sound.started', { phase: preview ? 'preview' : 'completion', status: `${Math.round(volume * 100)}%` }), failed);
  } catch (error) { failed(error); }
}
function setCompletionVolume(value) {
  $('completion-volume').value = String(value); $('completion-volume-value').value = `${value}%`;
  if (completionSound.audio) completionSound.audio.volume = value / 100;
}
$('completion-volume').oninput = () => setCompletionVolume(Number($('completion-volume').value));
$('completion-volume').onchange = async () => {
  const control = $('completion-volume'); const previous = preferences.completionVolume ?? 50;
  control.disabled = true;
  try { await savePreferences({ completionVolume: Number(control.value) }); setCompletionVolume(preferences.completionVolume ?? 50); }
  catch (error) { setCompletionVolume(previous); showError(error); }
  finally { control.disabled = false; }
};
$('completion-sound').onchange = async () => {
  const control = $('completion-sound'); const previous = preferences.completionSound !== false;
  control.disabled = true;
  try { await savePreferences({ completionSound: control.checked }); if (!control.checked) completionSound.audio?.pause(); }
  catch (error) { control.checked = previous; showError(error); }
  finally { control.disabled = false; }
};
$('preview-completion-sound').onclick = () => playCompletionSound(true);

function connectionLabels() {
  if (!state.options) return;
  const local = isLocal();
  const name = agentName();
  $('server-host').textContent = local ? 'This machine' : state.options.host;
  $('machine-badge').textContent = local ? 'LOCAL' : 'REMOTE';
  if (api?.mobile) $('prompt').placeholder = `Message ${name}…`;
  $('welcome-eyebrow').textContent = local ? `${name.toUpperCase()} ON YOUR MACHINE` : 'A LOCAL WINDOW TO YOUR SERVER';
  $('welcome-description').textContent = `Talk to ${name} here. Your code and commands run on ${local ? 'this' : 'your remote'} machine.`;
  $('workspace-label').textContent = local ? 'Local workspace' : 'Server workspace';
  $('workspace').setAttribute('aria-label', $('workspace-label').textContent);
  $('transport-note').textContent = local ? `Local connection · ${name} runs on this machine` : `Encrypted SSH connection · ${name} runs remotely`;
  if (switchingAgent()) $('transport-note').textContent = 'Next message shares the title, recent text and changed file paths with ' + name + '.';
  const permissions = $('permissions'), provider = selectedProvider(), permissionOptions = agentMetadata(provider)?.permissionOptions;
  const labels = { 'read-only': 'Read only', 'workspace-write': 'Workspace access', 'danger-full-access': local ? 'Full local access' : 'Full server access' };
  for (const option of permissions.options) {
    const supported = permissionOptions?.find(entry => entry.value === option.value);
    option.hidden = option.disabled = Boolean(permissionOptions && !supported);
    option.textContent = supported?.label || labels[option.value];
  }
  if (!switchingAgent() && permissions.dataset.provider !== provider && !drafts.restoring && permissions.selectedOptions[0]?.disabled) permissions.value = 'workspace-write';
  permissions.dataset.provider = provider;
  permissions.title = permissions.selectedOptions[0]?.disabled ? `This saved access setting is unsupported by ${name}. Choose an available option.` : 'Full access runs commands without approval prompts.';
  $('folder-title').textContent = local ? 'Choose a local folder' : 'Choose a server folder';
  $('folder-description').textContent = `Choose where ${name} should work ${local ? 'on this machine' : 'on the server'}. Any folder can be a project.`;
  $('folder-label').textContent = local ? 'Local folder path' : 'Server folder path';
  $('folder-list').setAttribute('aria-label', local ? 'Local folders' : 'Server folders');
}

function settingsMode() {
  const local = $('connection-mode').value === 'local';
  $('local-settings').hidden = $('local-settings').disabled = !local;
  $('ssh-settings').hidden = $('ssh-settings').disabled = local;
  updateSettingsActions();
}

function settingsConnectionOptions() {
  const local = $('connection-mode').value === 'local';
  const current = state.options || {};
  const executablePath = local ? $('codex-path').value : providerPreference(current, 'codex').executablePath;
  const providerOptions = { ...state.options?.providerOptions };
  const paths = new Map([...document.querySelectorAll('input[data-provider-path]')].map(input => [input.dataset.providerPath, local ? input.value : providerPreference(current, input.dataset.providerPath).executablePath]));
  for (const input of $('provider-settings').querySelectorAll('input[data-provider]')) providerOptions[input.dataset.provider] = { ...providerOptions[input.dataset.provider], enabled: input.checked, executablePath: paths.get(input.dataset.provider) ?? providerPreference(current, input.dataset.provider).executablePath };
  return { provider: 'codex', mode: $('connection-mode').value, sharedServer: local ? Boolean(current.sharedServer) : $('shared-server').checked, ...Object.fromEntries(['host', 'port', 'key', 'cwd'].map(key => [key, local ? current[key] : $(key === 'cwd' ? 'default-cwd' : key).value])), localCwd: local ? $('local-cwd').value : current.localCwd, executablePath, ...(Object.keys(providerOptions).length ? { providerOptions } : {}) };
}
function providerPreference(options, id) {
  const agent = options?.agents?.find(agent => agent.id === id) || agentMetadata(id);
  return { enabled: options?.providerOptions?.[id]?.enabled ?? agent?.enabled ?? agent?.defaultEnabled ?? true, executablePath: String(options?.providerOptions?.[id]?.executablePath ?? (id === 'codex' ? options?.executablePath ?? options?.codexPath : '') ?? '').trim() };
}
function changedProviders(next) {
  const ids = new Set(['codex', ...(state.options?.agents || agents.available).map(agent => agent.id), ...Object.keys(state.options?.providerOptions || {}), ...Object.keys(next.providerOptions || {})]);
  return [...ids].filter(id => JSON.stringify(providerPreference(next, id)) !== JSON.stringify(providerPreference(state.options, id)));
}
function machineSettingsChanged(next) {
  const current = state.options || {};
  const fields = next.mode === 'local' ? ['localCwd'] : ['host', 'port', 'key', 'cwd'];
  return next.mode !== (current.mode || 'ssh') || next.mode === 'ssh' && Boolean(next.sharedServer) !== Boolean(current.sharedServer) || fields.some(key => key === 'port' ? Number(next[key] ?? 22) !== Number(current[key] ?? 22) : String(next[key] || '').trim() !== String(current[key] || '').trim());
}
function connectionSettingsChanged(next = settingsConnectionOptions()) {
  return machineSettingsChanged(next) || changedProviders(next).length > 0;
}
function renderProviderSettings(options) {
  const available = options.agents || agents.available;
  $('provider-settings').replaceChildren();
  for (const agent of available.length ? available : [{ id: 'codex', name: 'Codex' }]) {
    const label = document.createElement('label'); label.className = 'provider-setting';
    const input = document.createElement('input'); input.type = 'checkbox'; input.dataset.provider = agent.id; input.checked = providerPreference(options, agent.id).enabled;
    const text = document.createElement('span'); text.textContent = agent.name;
    const detail = document.createElement('small'); detail.textContent = agent.available === false ? 'Adapter not installed yet' : agent.connected ? 'Connected' : 'Starts when enabled';
    text.append(detail); label.append(input, text); $('provider-settings').append(label);
  }
}
function connectionBusy() {
  const working = thread => thread?.status?.type === 'active';
  return state.connected && Boolean(state.active.size || state.dispatching.size || composerSends.size || state.sending || state.commandBusy || working(state.thread) || state.threads.some(working) || [...state.pinnedThreads.values()].some(working));
}
function settingsBusy(next = settingsConnectionOptions()) {
  if (machineSettingsChanged(next)) return connectionBusy();
  const changed = new Set(changedProviders(next));
  return state.connected && (state.sending || composerSends.size > 0 || state.commandBusy || [...state.active.keys()].some(id => changed.has(identityProvider(id))) || [...state.threads, ...state.pinnedThreads.values(), state.thread].some(thread => thread?.status?.type === 'active' && changed.has(threadProvider(thread))));
}
function updateSettingsActions() {
  $('save-connect').hidden = state.connected && !connectionSettingsChanged();
  $('save-connect').disabled = state.connecting || state.recovering || settingsBusy();
  $('save-connect').title = settingsBusy() ? 'Finish or stop affected tasks before changing these settings' : '';
}

function fillSettings(options) {
  $('share-shortcuts').hidden = !api.exportShortcuts || !api.importShortcuts;
  $('zcode-auto-reset-setting').hidden = !api.setZCodeAutoReset;
  $('zcode-auto-reset').checked = preferences.zcodeAutoReset?.[accessKey()]?.enabled === true;
  $('history-sync-interval').value = String(preferences.historySyncMinutes ?? 10);
  $('skip-test-diffs').checked = preferences.skipTestDiffs !== false;
  $('completion-sound').checked = preferences.completionSound !== false;
  setCompletionVolume(preferences.completionVolume ?? 50);
  $('file-opener').value = preferences.fileOpener || 'vscode';
  $('file-opener').querySelector('[value="reveal"]').textContent = navigator.platform.includes('Mac') ? 'Show in Finder' : 'Show in file manager';
  $('connection-mode').value = options.mode || 'ssh';
  $('host').value = options.host;
  $('port').value = options.port;
  $('key').value = options.key;
  $('shared-server').checked = Boolean(options.sharedServer);
  $('default-cwd').value = options.cwd;
  $('local-cwd').value = options.localCwd || '';
  for (const input of document.querySelectorAll('input[data-provider-path]')) input.value = providerPreference(options, input.dataset.providerPath).executablePath;
  renderProviderSettings(options);
  settingsMode();
}

function isWriterConflict(error) { return /already has an active writer/i.test(error.message || String(error)); }
function errorMessage(raw) {
  const cleaned = raw.replace(/^Error invoking remote method '[^']+':\s*/, '').replace(/^Error:\s*/, '');
  let value = cleaned, message = cleaned, code;
  for (let depth = 0; depth < 8; depth++) {
    if (typeof value === 'string') {
      try { value = JSON.parse(value); } catch { message = value; break; }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) break;
    if (typeof value.code === 'string' || typeof value.code === 'number') code = value.code;
    if (value.error && typeof value.error === 'object') { value = value.error; continue; }
    if (typeof value.message !== 'string') break;
    message = value.message; value = message;
  }
  return code === undefined ? message : `${message} (${code})`;
}
function showError(error, context) {
  const { threadId, provider, kind, retryTurnId, draftKey, revision } = context || {};
  const raw = error.message || String(error);
  let message = errorMessage(raw);
  if (isWriterConflict(error)) {
    if (state.writerConflicts.has(queueKey(threadId ?? state.thread?.id))) {
      if (!threadId || state.thread?.id === threadId) { dismissError(); updateBusy(); }
      return;
    }
    message = `Another ${agentName(provider || (threadId ? identityProvider(threadId) : selectedProvider()))} session owns this chat.`;
  }
  const notice = { message, raw, threadId, provider, kind, retryTurnId };
  if (draftKey) {
    if (kind === 'shortcut') notice.message = `Shortcut failed: ${message}`;
    draftErrors.set(draftKey, { ...notice, draftKey, revision });
    if (state.thread || !drafts.target || newDraftKey(drafts.target) !== draftKey || drafts.revision !== revision) return;
    return renderScopedError(true);
  }
  if (threadId) {
    threadErrors.set(threadId, notice);
    if (state.thread?.id !== threadId) return;
  } else if (provider) {
    const notices = providerErrors.get(provider) || new Map();
    notices.delete(kind);
    notices.set(kind, notice);
    providerErrors.set(provider, notices);
    if (selectedProvider() !== provider || threadErrors.has(state.thread?.id)) return;
  }
  displayError(notice);
}
function displayError(notice) {
  visibleError = notice;
  $('error').hidden = !notice;
  if (!notice) return;
  $('error-text').textContent = notice.message;
  $('error-text').title = notice.raw;
  $('error-text').scrollTop = 0;
}
function renderScopedError(navigating = false) {
  if (!navigating && visibleError && !visibleError.threadId && !visibleError.provider && !visibleError.draftKey && !$('error').hidden) return;
  const key = !state.thread && drafts.target && newDraftKey(drafts.target);
  if (key && draftErrors.has(key) && draftErrors.get(key).revision !== drafts.revision) draftErrors.delete(key);
  const notice = draftErrors.get(key) || threadErrors.get(state.thread?.id) || [...(providerErrors.get(selectedProvider())?.values() || [])].at(-1);
  if (notice !== visibleError || $('error').hidden === Boolean(notice)) displayError(notice);
}
function clearScopedError(errors, key) {
  const showing = visibleError && errors.get(key) === visibleError;
  errors.delete(key);
  if (showing) renderScopedError();
}
function clearProviderError(provider, kind) {
  const notices = providerErrors.get(provider);
  if (!notices?.has(kind)) return;
  clearScopedError(notices, kind);
  if (!notices.size) providerErrors.delete(provider);
}
function dismissError() {
  const notice = visibleError;
  displayError();
  if (notice?.draftKey) draftErrors.delete(notice.draftKey);
  else if (notice?.threadId) threadErrors.delete(notice.threadId);
  else if (notice?.provider) clearProviderError(notice.provider, notice.kind);
}
function threadErrorHandler(threadId, provider) {
  const options = state.options;
  return error => { if (state.options === options) showError(error, { threadId, provider }); };
}
function status(text) {
  machineView?.status(state.connected, text, state.options);
  $('server-status').textContent = text;
  $('connection-dot').classList.toggle('online', state.connected);
  $('connect').hidden = state.connected;
  $('connect').textContent = state.connecting ? 'Connecting…' : 'Connect';
  $('connect').disabled = state.connecting;
  $('save-connect').disabled = state.connecting;
  updateSettingsActions();
  updateBusy();
}
const peerTurns = new Map();
const activeStarts = new Map();
const turnTimer = document.createElement('span');
turnTimer.setAttribute('aria-hidden', 'true');
turnTimer.style.fontVariantNumeric = 'tabular-nums';
let turnTick;
function refreshTurnTimer() {
  clearTimeout(turnTick);
  if (!turnTimer.isConnected) return;
  const start = activeStarts.get(state.thread?.id);
  if (!start) return;
  const elapsed = Math.max(0, Date.now() - start.at);
  const seconds = Math.floor(elapsed / 1000);
  turnTimer.textContent = ` · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  if (!document.hidden && machineView?.current() !== false) turnTick = setTimeout(refreshTurnTimer, 1000 - elapsed % 1000);
}
document.addEventListener('visibilitychange', refreshTurnTimer);
function setActiveTurn(threadId, turn) {
  const previous = activeStarts.get(threadId);
  const fallback = previous && (!previous.id || previous.id === turn.id) ? previous.at : Date.now();
  const reported = turn.startedAtMs ?? (Number.isFinite(turn.startedAt) ? turn.startedAt * 1000 : turn.items?.[0]?.startedAtMs);
  const at = Number.isFinite(reported) && reported > 0 ? Math.min(reported, fallback) : fallback;
  activeStarts.set(threadId, { id: turn.id, at });
  state.active.set(threadId, turn.id);
  if (turn.fromPeer) peerTurns.set(threadId, turn.id);
  else peerTurns.delete(threadId);
}
function requireQueueHistory(queue, turnId) {
  // Recheck from the last local completion so an intervening stop cannot be skipped.
  queue.awaitedTurn = queue.awaitedTurn?.completed ?? queue.awaitedTurn ?? turnId;
}
function clearActiveForHistory(threadId) {
  // History can report an idle thread before its stop notification arrives.
  const turnId = state.active.get(threadId);
  if (turnId && identityProvider(threadId) === 'claude') {
    const queue = state.queues.get(queueKey(threadId));
    if (queue?.messages.length && !queue.paused) requireQueueHistory(queue, turnId);
  }
  state.active.delete(threadId);
}
function isPeerTurn(threadId) {
  return peerTurns.has(threadId) && peerTurns.get(threadId) === state.active.get(threadId);
}
function composerTurnRunning() {
  return state.connected && (state.owned.has(state.thread?.id) && state.active.has(state.thread?.id)
    || threadProvider(state.thread) === 'zcode' && state.thread?.status?.type === 'active' && agentMetadata('zcode')?.connected !== false);
}
function canStopTurn() {
  return state.connected && !state.connecting && !composerSending() && !state.loading && !state.commandBusy && composerTurnRunning() && !isPeerTurn(state.thread?.id) && !$('prompt').value.trim() && !state.images.length;
}
function conversationAccess(thread = state.thread) {
  if (state.options?.mode !== 'local' || !thread || threadProvider(thread) !== 'codex') return null;
  const access = conversationSync.ownership.get(thread.id);
  return (conversationSync.historyEnabled || conversationSync.status?.enabled && access?.waiting) ? access : null;
}
function conversationReadOnly(thread) { const access = conversationAccess(thread); return Boolean(access && (!access.owned || access.requested)); }
function syncBelongsHere(entry) {
  let { kind, id, machine } = entry;
  if (!id && entry.key) { try { [kind, machine, id] = JSON.parse(entry.key); } catch { return false; } }
  if (kind === 'shortcuts') return true;
  if (machine && machine !== accessKey()) return false;
  const workspace = entry.workspace || entry.previousWorkspace;
  if (kind === 'draft' && workspace) {
    if (state.thread || drafts.nextTarget) return false;
    const target = drafts.target || composerTarget();
    if (entry.previousWorkspace) return target.projectId ? workspace.projectId === target.projectId : workspace.cwd === target.cwd;
    // A cleared or remapped draft may no longer have a slot in the new-chat index.
    return workspace.projectId === target.projectId && workspace.cwd === target.cwd
      && (entry.local === null || entry.detached || (workspace.itemId ?? null) === (target.itemId ?? null));
  }
  if (kind === 'draft' || kind === 'messagePin') { try { const parts = JSON.parse(id); id = kind === 'draft' ? parts[1] : parts[0]; } catch { return false; } }
  return typeof id === 'string' && id === state.thread?.id;
}
function renderHeaderSync() {
  const indicator = $('conversation-sync-status'), access = conversationAccess();
  const sync = conversationSync.statusOptions === state.options ? conversationSync.status : null;
  const failure = sync?.historyErrors?.find(entry => entry.id === state.thread?.id)?.message || sync?.queueErrors?.find(syncBelongsHere)?.message || sync?.conflicts?.find(syncBelongsHere) && 'Changes need your choice' || sync?.error;
  indicator.hidden = state.thread ? !failure && !access?.syncPending : !sync?.conflicts?.some(syncBelongsHere);
  indicator.dataset.status = failure ? 'error' : 'pending';
  indicator.setAttribute('aria-label', failure ? 'Sync needs attention' : 'History upload pending');
  $('conversation-sync-tooltip').textContent = failure ? 'Sync needs attention: ' + failure : 'History upload pending';
  const panel = $('conversation-sync-panel'), target = state.thread ? queueKey(state.thread.id) : JSON.stringify(drafts.target || composerTarget());
  if (indicator.hidden || panel.dataset.target !== target) {
    if (panel.matches(':popover-open')) panel.hidePopover();
    hideSyncTooltip();
  }
  panel.dataset.target = target;
  positionSyncPanel($('conversation-sync-tooltip'));
}
function positionHeaderPopover(button, panel) {
  if (!panel.matches(':popover-open')) return;
  const anchor = button.getBoundingClientRect(), bounds = panel.getBoundingClientRect();
  panel.style.left = `${Math.max(12, Math.min(innerWidth - bounds.width - 12, anchor.right - bounds.width))}px`;
  panel.style.top = `${Math.max(12, Math.min(innerHeight - bounds.height - 12, anchor.bottom + 10))}px`;
}
function positionSyncPanel(panel = $('conversation-sync-panel')) { positionHeaderPopover($('conversation-sync-status'), panel); }
function hideSyncTooltip() {
  const tooltip = $('conversation-sync-tooltip');
  if (tooltip.matches(':popover-open')) tooltip.hidePopover();
}
function showSyncTooltip() {
  if ($('conversation-sync-status').hidden || $('conversation-sync-panel').matches(':popover-open')) return;
  const tooltip = $('conversation-sync-tooltip');
  if (!tooltip.matches(':popover-open')) tooltip.showPopover();
  positionSyncPanel(tooltip);
}
$('conversation-sync-status').onpointerenter = showSyncTooltip;
$('conversation-sync-status').onpointerleave = hideSyncTooltip;
$('conversation-sync-status').onfocus = showSyncTooltip;
$('conversation-sync-status').onblur = hideSyncTooltip;
$('conversation-sync-status').onclick = () => {
  hideSyncTooltip();
  const panel = $('conversation-sync-panel');
  if (panel.matches(':popover-open')) { panel.hidePopover(); return; }
  renderConversationSyncNotice();
  if ($('conversation-sync-status').hidden) return;
  panel.showPopover(); positionSyncPanel();
};
$('conversation-sync-panel').addEventListener('toggle', event => $('conversation-sync-status').setAttribute('aria-expanded', String(event.newState === 'open')));
$('close-conversation-sync').onclick = () => $('conversation-sync-panel').hidePopover();
addEventListener('resize', () => { positionSyncPanel(); positionSyncPanel($('conversation-sync-tooltip')); positionHeaderPopover($('conversation-info'), $('conversation-usage-tooltip')); });
function renderConversationAccess() {
  const access = conversationAccess(), panel = $('conversation-ownership');
  panel.hidden = !access || access.owned && !access.requested && !access.needsHistory;
  $('conversation-owner').textContent = !access ? '' : access.owned ? access.requested ? 'Transfer requested · finish the current task to hand over' : access.needsHistory ? 'Load the shared history to continue on this computer' : '' : access.waiting ? `Waiting for ${access.name} to finish and sync` : `${access.busy ? 'Running on' : 'Read only · owned by'} ${access.name}`;
  const button = $('take-conversation'); button.hidden = Boolean(access?.owned); button.textContent = access?.waiting ? 'Transfer requested' : 'Use on this computer';
  button.disabled = !state.connected || state.loading || state.sending || Boolean(access?.waiting) || Boolean(conversationSync.requesting);
  $('cancel-conversation-request').hidden = !access?.waiting;
  $('cancel-conversation-request').disabled = Boolean(conversationSync.requesting);
  $('load-synced-history').hidden = !access?.updatesAvailable;
  $('load-synced-history').disabled = state.loading || state.sending || state.active.has(state.thread?.id);
  renderHeaderSync();
}
$('load-synced-history').onclick = () => { if (state.thread && !state.loading && !state.sending && !state.active.has(state.thread.id)) return openThread(state.thread, true, true).then(refreshConversationSync).catch(showError); };
$('take-conversation').onclick = async () => {
  if (!state.thread || conversationSync.requesting) return;
  const thread = state.thread, options = state.options;
  conversationSync.requesting = true; renderConversationAccess();
  try { await api.requestConversation(thread.id); if (state.options === options) await refreshConversationSync(); }
  catch (error) { if (state.options === options) showError(error); }
  finally { conversationSync.requesting = false; renderConversationAccess(); }
};
$('cancel-conversation-request').onclick = async () => {
  if (!state.thread || !conversationAccess()?.waiting || conversationSync.requesting) return;
  const thread = state.thread, options = state.options;
  conversationSync.requesting = true; renderConversationAccess();
  try { await api.cancelConversationRequest(thread.id); if (state.options === options) await refreshConversationSync(); }
  catch (error) { if (state.options === options) showError(error); }
  finally { conversationSync.requesting = false; renderConversationAccess(); }
};
function updateSendButton() {
  const stop = canStopTurn();
  const busy = composerTurnRunning();
  const interruption = interruptions.get(state.thread?.id);
  const interrupting = Boolean(interruption?.pending && interruption.options === state.options);
  $('send').hidden = false; $('send').type = stop ? 'button' : 'submit';
  $('send').textContent = stop ? '■' : '↑'; $('send').classList.toggle('stop-send', stop);
  $('send').title = stop ? 'Stop task' : busy ? 'Send after the current turn finishes' : 'Send message';
  $('send').setAttribute('aria-label', stop ? 'Stop task' : 'Send message');
  $('send').disabled = !stop && modelUnavailable() || agentMetadata(selectedProvider())?.connected === false || !state.connected || state.connecting || composerSending() || state.commandBusy || state.loading || openingConversation() || interrupting || queueLocked(state.queues.get(queueKey(state.thread?.id))) || state.images.some(image => !image.url);
  if (!stop && (state.messageEdit || conversationReadOnly())) $('send').disabled = true;
  $('send-time').disabled = $('send-repeat').disabled = $('send').disabled;
  renderConversationAccess();
}
async function stopTurn() {
  if (!canStopTurn()) return;
  endWorkflow(state.thread.id);
  const operation = { options: state.options, threadId: state.thread.id, turnId: state.active.get(state.thread.id), pending: true };
  const previous = interruptions.get(operation.threadId);
  if (previous?.pending && previous.options === operation.options) return;
  interruptions.set(operation.threadId, operation); updateSendButton(); updateMessageEdits();
  try { await rpc('turn/interrupt', { threadId: operation.threadId, turnId: operation.turnId }); }
  catch (error) {
    if (interruptions.get(operation.threadId) === operation) {
      interruptions.delete(operation.threadId);
      if (state.options === operation.options) showError(error, { threadId: operation.threadId });
    }
  } finally {
    operation.pending = false;
    updateSendButton(); updateMessageEdits();
  }
}
function updateBusy(threadId = null) {
  $('open-find').hidden = !state.thread;
  if (conversationFind && conversationFind.selection !== state.selection) closeFind();
  if (typeof threadId === 'string' && state.thread?.id !== threadId) {
    renderThreadIndicators(threadId);
    if ($('settings-dialog').open) updateSettingsActions();
    return;
  }
  renderFinishedButton();
  renderConversationSyncNotice();
  renderWorkflow();
  renderUnfinished();
  renderHelpers();
  for (const button of $('shortcut-buttons').children) {
    if (button.dataset.mode !== 'workflow') button.disabled = shortcutUnavailable({ mode: button.dataset.mode });
  }
  const compact = state.connected && compacting.has(state.thread?.id);
  const busy = compact || composerTurnRunning();
  const waiting = interactionStatus(state.thread?.id);
  const sending = composerSending();
  const opening = openingConversation();
  $('writer-notice').hidden = !state.writerConflicts.has(queueKey(state.thread?.id));
  $('activity').hidden = !$('writer-notice').hidden && !busy && !sending && !state.loading && !opening;
  $('retry-writer').disabled = composerSending() || state.loading || !state.connected;
  updateSendButton();
  updateSettingsActions();
  $('attach-images').disabled = composerSending() || state.loading || opening;
  const offline = !state.connected && canUseOffline();
  const offlineStatus = state.offlineHistory === 'cached' ? 'Offline · Saved messages · Drafts stay here'
    : state.offlineHistory === 'unavailable' ? `Offline · No saved messages on this ${api.mobile ? 'phone' : 'computer'}` : 'Offline · Drafts stay here';
  const historyStatus = state.offlineHistory === 'cached'
    ? state.connecting || state.loading ? 'Saved messages · Refreshing conversation…' : 'Saved messages · Live history unavailable'
    : '';
  // A phone has no other place that says it is still connecting or loading.
  const linking = Boolean(api.mobile && state.connecting && !state.loading), fetching = Boolean(api.mobile && (state.connecting || state.loading));
  // Disabling the box closes a phone's keyboard, so the chat that stays open during a reconnect can still be written in.
  const writable = fetching && state.offlineHistory === 'cached' && !opening;
  $('prompt').disabled = !writable && (opening || state.loading || state.connecting && !offline || drafts.suspended);
  $('prompt').readOnly = composerSending() || Boolean(state.commandBusy);
  $('timeline').classList.toggle('loading', state.loading && !state.historyView);
  $('timeline').classList.toggle('fetching', Boolean(fetching && state.thread));
  $('activity').classList.toggle('busy', (busy || fetching) && !waiting);
  $('activity').classList.toggle('waiting', Boolean(waiting));
  const activity = opening ? 'Opening conversation…' : sending ? 'Sending…' : linking && !state.connected ? 'Connecting…' : historyStatus && state.connected ? historyStatus
    : state.loading ? (state.historyView ? 'Refreshing conversation…' : 'Loading conversation…') : waiting || (linking ? 'Loading…' : compact ? 'Compacting context…' : '');
  if (!activity && busy) {
    const id = state.thread.id;
    if (!activeStarts.has(id)) activeStarts.set(id, { id: state.active.get(id), at: Date.now() });
    $('activity').replaceChildren(`${agentName()} is working ${isLocal() ? 'locally' : 'on the server'}…`, turnTimer);
  } else $('activity').textContent = activity || (offline ? offlineStatus : '');
  refreshTurnTimer();
  $('model').disabled = state.loading || busy || composerSending() || Boolean(state.messageEdit);
  $('workspace').readOnly = state.sending;
  $('effort').disabled = state.loading || busy;
  $('speed').disabled = state.loading || composerSending();
  $('permissions').disabled = state.loading || busy;
  $('new-chat').disabled = state.connecting && !offline || state.sending || state.commandBusy;
  $('plan-mode').hidden = !modes.plan;
  $('browse-workspace').disabled = !state.connected || state.sending || state.loading;
  $('choose-project').disabled = !state.connected || state.sending || state.loading;
  renderQueue();
  renderSchedules();
  renderThreadIndicators(typeof threadId === 'string' ? threadId : null);
  renderUsage();
  renderMessagePins();
  updateMessageEdits();
  if (!drafts.timer && !drafts.autosave && !drafts.dirty) saveComposerDraft();
  resumeSidebarSelection();
}
function stoppingTurn() {
  const id = state.thread?.id, stop = interruptions.get(id);
  return Boolean(stop && stop.options === state.options && (!stop.turnId || stop.turnId === state.active.get(id)));
}
function editSendState() {
  const id = state.thread?.id, send = composerSend();
  const sending = Boolean(send || state.dispatching.has(queueKey(id)));
  const active = state.active.get(id);
  return { sending, blocked: turnId => Boolean(send?.edit || sending && active !== turnId) };
}
function canInterruptForEdit() {
  const id = state.thread?.id;
  return state.active.has(id) && composerTurnRunning() && supports('turn/interrupt') && !stoppingTurn();
}
function updateMessageEdits() {
  const turns = new Set();
  const nativeEdit = supportsNativeEdit(state.thread);
  const readOnly = conversationReadOnly();
  const running = turnBlocksSend(state.thread?.id) || composerTurnRunning();
  const wait = running && !canInterruptForEdit();
  const { sending, blocked } = editSendState();
  const disabled = switchingAgent() || readOnly || state.commandBusy || state.loading || state.historyLoadFailed || state.offlineHistory === 'cached'
    || (nativeEdit ? Boolean(state.nativeQueues.get(state.thread?.id)?.items.length) : !state.connected || modelUnavailable() || !supports('thread/revert'));
  $('resend-message').disabled = Boolean(sending || state.messageEdit?.uncertain || state.messageEdit?.stale || readOnly || wait);
  $('resend-message').title = wait ? 'Wait for the task to stop before resending' : '';
  if (state.messageEdit) $('resend-message').textContent = running ? 'Stop & resend' : 'Save & resend';
  $('cancel-message-edit').disabled = Boolean(resending());
  $('edited-message').readOnly = Boolean(resending() || state.messageEdit?.uncertain);
  for (const button of $('timeline').querySelectorAll('.edit-message')) {
    const turnId = button.dataset.turnId;
    button.hidden = turns.has(turnId) || Boolean(nativeEdit && button.dataset.canEdit !== 'true');
    if (!button.hidden) turns.add(turnId);
    button.disabled = disabled || blocked(turnId);
  }
}
function supportsNativeEdit(thread) {
  return agentMetadata(threadProvider(thread))?.methods?.includes('thread/edit') === true;
}
function mergeRateLimit(previous = {}, incoming = {}) {
  const merged = { ...previous };
  for (const [key, value] of Object.entries(incoming)) {
    if (value == null) continue;
    merged[key] = ['primary', 'secondary', 'credits'].includes(key) ? { ...previous[key], ...Object.fromEntries(Object.entries(value).filter(([, field]) => field != null)) } : value;
  }
  return merged;
}
function applyRateLimit(snapshot) {
  const account = usage.account || {};
  const id = snapshot.limitId || account.rateLimits?.limitId || 'codex';
  const previous = account.rateLimitsByLimitId?.[id] || (id === (account.rateLimits?.limitId || 'codex') ? account.rateLimits : null) || {};
  const merged = mergeRateLimit(previous, snapshot);
  usage.account = { ...account, rateLimits: !account.rateLimits || id === (account.rateLimits.limitId || 'codex') ? merged : account.rateLimits, rateLimitsByLimitId: { ...account.rateLimitsByLimitId, [id]: merged } };
}
function pollUsage() {
  if (machineView?.current() === false && Date.now() - (usage.lastReadAt || 0) < 5 * 60000) return;
  return refreshUsage();
}
async function refreshUsage() {
  if (!state.connected || usage.reading || usage.resetting === usage.generation || !supports('account/rateLimits/read')) return;
  usage.lastReadAt = Date.now();
  const excludeResetCreditDetails = selectedProvider() === 'zcode' && !$('usage-panel').matches(':popover-open');
  const request = { options: state.options, generation: usage.generation, updates: [] }; usage.reading = request;
  renderUsage();
  try {
    const model = selectedProvider() === 'zcode' ? $('model').value : '';
    const result = await rpc('account/rateLimits/read', { excludeResetCreditDetails, ...(model ? { model } : {}) });
    if (request.options !== state.options || request.generation !== usage.generation || !state.connected) return;
    usage.account = result;
    for (const snapshot of request.updates) applyRateLimit(snapshot);
    usage.updatedAt = Date.now(); usage.error = null;
  } catch (error) {
    if (request.options === state.options && request.generation === usage.generation) {
      if (selectedProvider() === 'zcode') usage.account = null;
      usage.error = error.message;
    }
  } finally {
    if (usage.reading === request) {
      usage.reading = null;
      if (excludeResetCreditDetails && $('usage-panel').matches(':popover-open')) await refreshUsage();
      else renderUsage();
    }
  }
}
async function useUsageReset(credit) {
  if (usage.resetting != null || usage.reading || usage.error || !state.connected || !usage.account?.rateLimitResetCredits?.credits?.includes(credit)) return;
  const generation = usage.generation;
  usage.resetting = generation; usage.resetNotice = null; renderUsage();
  let outcome;
  try {
    outcome = await api.useUsageReset({ machine: accessKey(), provider: selectedProvider(), model: usage.model, creditId: credit.id });
  } catch { outcome = 'unconfirmed'; }
  finally { usage.resetting = null; }
  if (generation !== usage.generation || !state.connected || outcome === 'cancelled') { renderUsage(); return; }
  const notices = {
    reset: 'Reset applied.', alreadyRedeemed: 'Reset already applied.',
    notSubmitted: 'Could not check available resets. No reset was sent. Try again.',
    nothingToReset: 'No limits are eligible for a reset right now.', noCredit: 'This reset is no longer available.'
  };
  usage.resetNotice = { generation, text: notices[outcome] || 'Reset unconfirmed. Check your remaining resets before trying again.' };
  await refreshUsage();
}
function usageWindowLabel(minutes, fallback) {
  if (!Number.isFinite(minutes) || minutes <= 0) return fallback;
  if (minutes === 10080) return 'Week';
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}
function usageDateRow(label, timestamp, fallback = 'Not available') {
  const row = document.createElement('div'); row.className = 'usage-reset';
  const caption = document.createElement('span'); caption.className = 'usage-reset-label'; caption.textContent = label; row.append(caption);
  const date = new Date(timestamp * 1000);
  if (Number.isFinite(timestamp) && timestamp > 0 && Number.isFinite(date.getTime())) {
    const time = document.createElement('time'); time.dateTime = date.toISOString();
    const day = document.createElement('strong'); day.textContent = date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
    const clock = document.createElement('span'); clock.textContent = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    time.append(day, clock); row.append(time);
  } else {
    const unknown = document.createElement('span'); unknown.className = 'muted'; unknown.textContent = fallback; row.append(unknown);
  }
  return row;
}
const conversationTokenFormat = new Intl.NumberFormat();
const conversationUsageCacheMs = 30000;
function hideConversationUsage() {
  const tooltip = $('conversation-usage-tooltip');
  if (tooltip.matches(':popover-open')) tooltip.hidePopover();
}
function renderConversationUsage() {
  const button = $('conversation-info'), tooltip = $('conversation-usage-tooltip'), threadId = state.thread?.id;
  button.hidden = !threadId;
  if (!threadId || tooltip.dataset.threadId !== threadId) { hideConversationUsage(); tooltip.textContent = ''; }
  tooltip.dataset.threadId = threadId || '';
  if (!threadId || !tooltip.matches(':popover-open')) return;
  const value = usage.totals.get(threadId), total = value?.total;
  let text = usage.totalReads.has(threadId) ? 'Loading token usage…' : 'Token usage unavailable';
  if (total) {
    const label = value.estimated ? 'Estimated total tokens' : value.recorded ? 'Recorded tokens' : threadProvider(state.thread) === 'zcode' ? 'Main thread tokens' : 'Total tokens';
    const fields = [[label, total.totalTokens], ['Input', total.inputTokens], ['Output', total.outputTokens], ['Cached input', total.cachedInputTokens]];
    text = fields.filter(([, count]) => Number.isSafeInteger(count) && count >= 0).map(([name, count]) => `${name}: ${conversationTokenFormat.format(count)}`).join('\n');
  }
  if (tooltip.textContent !== text) tooltip.textContent = text;
  positionHeaderPopover(button, tooltip);
}
function rememberConversationUsage(threadId, value, cacheUnavailable = false) {
  if (!Number.isSafeInteger(value?.total?.totalTokens) || value.total.totalTokens < 0) {
    if (!cacheUnavailable) return;
    value = { total: null };
  }
  usage.totals.set(threadId, { ...value, updatedAt: Date.now() });
}
function invalidateProviderConversationUsage(provider) {
  for (const cache of [usage.totals, usage.totalReads]) {
    for (const threadId of cache.keys()) if (identityProvider(threadId) === provider) cache.delete(threadId);
  }
}
async function readConversationUsage(threadId) {
  const provider = identityProvider(threadId), agent = agentMetadata(provider);
  if (!threadId || !state.connected || agent?.connected === false || agent?.enabled === false || agent?.available === false || !supports('thread/tokenUsage/read', provider) || usage.totalReads.has(threadId)) return;
  const previous = usage.totals.get(threadId);
  if (previous && Date.now() - previous.updatedAt < conversationUsageCacheMs) return;
  const request = { options: state.options };
  usage.totalReads.set(threadId, request); renderConversationUsage();
  let value;
  try {
    value = await rpc('thread/tokenUsage/read', { threadId });
  } catch (error) {
    if (request.options === state.options && usage.totalReads.get(threadId) === request) trace('conversation.usage.failed', { threadId, error: error.message });
  } finally {
    if (usage.totalReads.get(threadId) === request) {
      if (request.options === state.options && usage.totals.get(threadId) === previous) rememberConversationUsage(threadId, value, true);
      usage.totalReads.delete(threadId);
      if (state.thread?.id === threadId) renderConversationUsage();
    }
  }
}
function showConversationUsage() {
  if (!state.thread) return;
  renderConversationUsage();
  const tooltip = $('conversation-usage-tooltip');
  if (!tooltip.matches(':popover-open')) tooltip.showPopover();
  renderConversationUsage();
  void readConversationUsage(state.thread.id);
}
$('conversation-info').onpointerenter = showConversationUsage;
$('conversation-info').onpointerleave = hideConversationUsage;
$('conversation-info').onfocus = showConversationUsage;
$('conversation-info').onblur = hideConversationUsage;
$('conversation-info').onclick = showConversationUsage;
function renderUsage() {
  renderConversationUsage();
  const meter = $('usage-meter');
  if (!state.connected) { meter.hidden = true; if ($('usage-panel').matches(':popover-open')) $('usage-panel').hidePopover(); $('usage-details').replaceChildren(); return; }
  const tokenUsage = usage.threads.get(state.thread?.id);
  const capacity = tokenUsage?.modelContextWindow; const tokens = tokenUsage?.last?.totalTokens;
  const context = Number.isFinite(capacity) && capacity > 0 && Number.isFinite(tokens) && tokens >= 0 ? Math.round(Math.max(0, Math.min(100, (capacity - tokens) / capacity * 100))) : null;
  const account = usage.account;
  const limit = account?.rateLimitsByLimitId?.[$('model').value] || account?.rateLimitsByLimitId?.codex || account?.rateLimits;
  const windows = ['primary', 'secondary'].flatMap((key, index) => {
    const value = limit?.[key];
    return typeof value?.usedPercent === 'number' && Number.isFinite(value.usedPercent) ? [{ label: usageWindowLabel(value.windowDurationMins, index ? 'Other' : 'Limit'), left: Math.round(Math.max(0, Math.min(100, 100 - value.usedPercent))), resetsAt: value.resetsAt }] : [];
  });
  const tightest = [...windows].sort((a, b) => a.left - b.left)[0];
  const unlimited = !windows.length && limit?.credits?.unlimited === true;
  const quotaRows = selectedProvider() === 'zcode' && windows.length
    ? [...windows].reverse().map(({ label, left }) => ({ label, left, name: `${label === 'Week' ? 'Weekly' : label} quota remaining` }))
    : [{ label: unlimited ? 'Credit' : tightest?.label || 'Quota', left: unlimited ? 100 : tightest?.left ?? null, name: unlimited ? 'Available credits' : 'Account quota remaining', unlimited }];
  const rows = [{ label: 'Ctx', left: context, name: 'Conversation context remaining' }, ...quotaRows];
  const keepFollowing = (meter.hidden || meter.childElementCount !== rows.length)
    && state.thread && !state.loading && timelineView.following && timelineAtBottom();
  meter.hidden = false;
  meter.classList.toggle('two-column', rows.length > 2);
  meter.replaceChildren();
  for (const value of rows) {
    const row = document.createElement('span'); row.className = 'usage-line' + (value.left != null && value.left <= 10 ? ' critical' : value.left != null && value.left <= 25 ? ' low' : '');
    const label = document.createElement('span'); label.className = 'usage-label'; label.textContent = value.label;
    const track = document.createElement('span'); track.className = 'usage-track'; track.setAttribute('role', 'progressbar'); track.setAttribute('aria-label', value.name); track.setAttribute('aria-valuemin', '0'); track.setAttribute('aria-valuemax', '100');
    if (value.left != null) track.setAttribute('aria-valuenow', String(value.left)); else track.setAttribute('aria-valuetext', 'Not reported yet');
    const fill = document.createElement('span'); fill.className = 'usage-fill'; fill.style.width = `${value.left ?? 0}%`; track.append(fill);
    const percent = document.createElement('span'); percent.className = 'usage-percent'; percent.textContent = value.unlimited ? '∞' : value.left == null ? '—' : `${value.left}%`;
    row.append(label, track, percent); meter.append(row);
  }
  const details = windows.map(value => usageDateRow(value.label === 'Week' ? 'Weekly reset' : `${value.label} reset`, value.resetsAt));
  const resets = account?.rateLimitResetCredits;
  if (Number.isSafeInteger(resets?.availableCount) && resets.availableCount >= 0) {
    const section = document.createElement('section'); section.className = 'usage-credits';
    const heading = document.createElement('h3'); heading.textContent = `Early resets · ${resets.availableCount} available`; section.append(heading);
    const available = (resets.credits || []).filter(credit => credit.status === 'available' && (credit.expiresAt == null || credit.expiresAt > Date.now() / 1000))
      .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
    for (const credit of available) {
      const label = (credit.title || 'Reset') + (credit.count > 1 ? ` × ${credit.count} · earliest expiry` : ' · expires');
      const row = usageDateRow(label, credit.expiresAt, credit.expiresAt === null ? 'No expiry' : 'Expiry unavailable');
      if (api.useUsageReset && resets.availableCount > 0 && credit.id) {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'subtle'; button.textContent = 'Use reset';
        button.disabled = Boolean(usage.reading || usage.error || usage.resetting != null);
        button.onclick = () => useUsageReset(credit);
        row.append(button);
      }
      section.append(row);
    }
    if (available.reduce((sum, credit) => sum + (credit.count || 1), 0) < resets.availableCount) {
      const unknown = document.createElement('p'); unknown.className = 'muted'; unknown.textContent = 'Some expiry dates unavailable.'; section.append(unknown);
    }
    details.push(section);
  }
  if (account?.plan) {
    if (account.plan.name) { const name = document.createElement('p'); name.textContent = account.plan.name; details.push(name); }
    details.push(usageDateRow('Plan ends', account.plan.expiresAt));
    if (account.plan.renewsAt) details.push(usageDateRow('Plan renews', account.plan.renewsAt));
  }
  const notices = [];
  if (usage.resetting === usage.generation) notices.push('Checking reset…');
  else if (usage.resetNotice?.generation === usage.generation) notices.push(usage.resetNotice.text);
  if (account?.resetMessage) notices.push(account.resetMessage);
  if (selectedProvider() === 'claude' && api.openLink) {
    const link = document.createElement('button');
    link.type = 'button'; link.className = 'subtle'; link.textContent = 'Manage resets on Claude.ai ↗';
    link.onclick = () => api.openLink('https://claude.ai/settings/usage').catch(showError);
    details.push(link);
  }
  if (account?.usageMessage) notices.push(account.usageMessage);
  if (!windows.length && !account?.usageMessage && !usage.error) notices.push(usage.reading ? 'Loading reset times…' : 'No reset time reported.');
  if (account?.ordinaryUsageAllowed === false) notices.push('Usage currently blocked.');
  if (usage.error) notices.push(`Could not refresh: ${usage.error}`);
  for (const text of notices) { const paragraph = document.createElement('p'); paragraph.textContent = text; details.push(paragraph); }
  $('usage-details').replaceChildren(...details);
  if (keepFollowing) scrollToBottom();
  positionUsagePanel();
}
function positionUsagePanel() {
  const panel = $('usage-panel');
  if (!panel.matches(':popover-open')) return;
  const anchor = $('usage-meter').getBoundingClientRect(); const bounds = panel.getBoundingClientRect();
  panel.style.left = `${Math.max(12, Math.min(innerWidth - bounds.width - 12, anchor.right - bounds.width))}px`;
  panel.style.bottom = `${Math.max(12, Math.min(innerHeight - bounds.height - 12, innerHeight - anchor.top + 8))}px`;
}
$('usage-meter').onclick = () => {
  if ($('usage-panel').matches(':popover-open')) { $('usage-panel').hidePopover(); return; }
  usage.resetNotice = null;
  renderUsage(); $('usage-panel').showPopover(); positionUsagePanel();
  return refreshUsage();
};
$('usage-panel').addEventListener('toggle', event => $('usage-meter').setAttribute('aria-expanded', String(event.newState === 'open')));
$('close-usage').onclick = () => $('usage-panel').hidePopover();
addEventListener('resize', positionUsagePanel);
function setTimelineFollowing(following, reading = null) {
  timelineView.following = following; timelineView.reading = reading;
  if (following) hidePinContext();
  $('jump-latest').hidden = following;
}
function timelineAtBottom() {
  const timeline = $('timeline');
  // A message box that just grew hides the end of the chat for a moment. Nobody has scrolled then.
  // The same goes for a phone that is folded or turned, which breaks all lines anew.
  if (timelineView.width && timelineView.width !== timeline.offsetWidth) return timelineView.following;
  const covered = Math.max(0, timelineView.height - timeline.clientHeight);
  return timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight - covered < 24;
}
// A long message, the phone's keyboard and the rows above the message box take space from the chat. Its end stays in view.
new ResizeObserver(() => {
  const { clientHeight: height, offsetWidth: width } = $('timeline'), moved = height < timelineView.height || width !== timelineView.width;
  timelineView.width = width;
  if (moved && timelineView.following && !timelineView.reading && !state.messageEdit) scrollToBottom();
  timelineView.height = height;
}).observe($('timeline'));
function scrollToBottom(force = false) {
  if (force) setTimelineFollowing(true);
  else if (state.messageEdit) {
    if (timelineView.following && !timelineAtBottom()) setTimelineFollowing(false);
    return;
  }
  if (timelineView.following) $('timeline').scrollTop = $('timeline').scrollHeight;
}
$('jump-latest').onclick = () => { scrollToBottom(true); acknowledgeVisibleThread(); };
function currentMessagePins() { return preferences.messagePins?.[accessKey()]?.[conversationRoot(state.thread?.id)] || []; }
function updateMessagePinButton(record) {
  if (!record.pinButton) return;
  const pinned = currentMessagePins().some(pin => pin.itemId === record.item.id);
  record.pinButton.title = pinned ? 'Unpin message' : 'Pin message';
  record.pinButton.setAttribute('aria-label', record.pinButton.title);
  record.pinButton.setAttribute('aria-pressed', String(pinned));
  record.element.classList.toggle('message-pinned', pinned);
  record.pinButton.disabled = pinnedMessages.saving || state.loading;
}
function renderMessagePins() {
  const bar = $('pinned-messages'); const pins = currentMessagePins();
  const key = JSON.stringify([accessKey(), state.thread?.id, pins]);
  const disabled = pinnedMessages.saving || state.loading;
  const barDisabled = disabled || Boolean(pinnedMessages.jumping);
  const changed = bar.dataset.key !== key;
  const updateButtons = changed || disabled !== pinnedMessages.disabled || state.items !== pinnedMessages.items;
  if (!updateButtons && barDisabled === pinnedMessages.barDisabled) return;
  pinnedMessages.disabled = disabled;
  pinnedMessages.barDisabled = barDisabled;
  pinnedMessages.items = state.items;
  bar.hidden = !pins.length;
  if (changed) {
    const threadId = state.thread?.id || '';
    const changedThread = bar.dataset.threadId !== threadId;
    bar.dataset.threadId = threadId;
    bar.dataset.key = key; bar.replaceChildren();
    for (const pin of pins.toReversed()) {
      const chip = document.createElement('span'); chip.className = 'pinned-message';
      const jump = document.createElement('button'); jump.type = 'button'; jump.className = 'jump-pinned-message';
      jump.innerHTML = pinIcon;
      const preview = document.createElement('span'); preview.textContent = pin.preview; jump.append(preview);
      jump.title = `Go to pinned message: ${pin.preview}`;
      jump.onclick = () => jumpToMessagePin(pin).catch(showError);
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'unpin-message'; remove.textContent = '×';
      remove.title = 'Unpin message'; remove.setAttribute('aria-label', `Unpin message: ${pin.preview}`);
      remove.onclick = () => saveMessagePin(pin, false).catch(showError);
      chip.append(jump, remove); bar.append(chip);
    }
    if (changedThread) bar.scrollLeft = 0;
  }
  for (const button of bar.querySelectorAll('button')) button.disabled = barDisabled;
  if (updateButtons) for (const record of state.items.values()) updateMessagePinButton(record);
}
async function saveMessagePin(pin, pinned) {
  if (!state.thread || pinnedMessages.saving) return;
  const machine = accessKey(), threadId = state.thread.id;
  pinnedMessages.saving = true; renderMessagePins();
  try {
    const saved = await api.savePreferences({ messagePin: { machine, threadId: conversationRoot(threadId), ...pin, pinned } });
    preferences.messagePins = saved.messagePins || {};
  } finally { pinnedMessages.saving = false; renderMessagePins(); scrollToBottom(); }
  if (pinned && state.thread?.id === threadId && accessKey() === machine) $('pinned-messages').scrollLeft = 0;
}
function hidePinContext() {
  if (pinnedMessages.context?.contains($('edit-message-form'))) {
    closeMessageEdit({ save: true });
    updateBusy();
  }
  pinnedMessages.context?.remove(); pinnedMessages.context = null;
}
function showPinContext(record) {
  const context = record.pinContext;
  if (!context) return;
  if (pinnedMessages.context !== context) hidePinContext();
  pinnedMessages.context = context;
  $('messages').before(context);
  context.querySelector('.load-pin-context').disabled = !state.turnCursor || Boolean(pinnedMessages.jumping);
  updateMessageEdits();
}
function renderPinnedItem(entry, pin, label = 'Pinned message') {
  if (entry.turnId !== pin.turnId || entry.item?.id !== pin.itemId) throw new Error('The coding agent returned a different pinned message.');
  const context = document.createElement('section'); context.className = 'pin-context'; context.setAttribute('aria-label', label);
  const body = document.createElement('div');
  const footer = document.createElement('div'); footer.className = 'pin-context-footer';
  const note = document.createElement('span'); note.textContent = 'More recent messages below';
  const load = document.createElement('button'); load.type = 'button'; load.className = 'subtle load-pin-context'; load.textContent = 'Load surrounding history';
  load.onclick = () => jumpToMessagePin(pin, true).catch(showError);
  footer.append(note, load); context.append(body, footer);
  const item = { ...entry.item, startedAtMs: entry.item.startedAtMs ?? entry.startedAtMs, completedAtMs: entry.item.completedAtMs ?? entry.completedAtMs };
  const record = renderItem(item, false, entry.turnId, body);
  if (!record) throw new Error('This pinned message cannot be displayed.');
  record.pinContext = context; showPinContext(record);
  return record;
}
async function jumpToMessagePin(pin, context = false) {
  if (!state.thread || state.loading || pinnedMessages.jumping) return;
  const operation = { selection: state.selection, started: performance.now(), source: 'cached', count: 0 };
  const find = () => { const record = state.items.get(pin.itemId); return record?.turnId === pin.turnId ? record : null; };
  if (!state.connected && !find()) throw new Error('Connect to load the pinned message.');
  pinnedMessages.jumping = operation; setTimelineFollowing(false, context ? find()?.element : null); renderMessagePins();
  const current = () => pinnedMessages.jumping === operation && state.selection === operation.selection;
  try {
    if (!find() && !context && !activeHandoff(state.thread.id) && agentMetadata(threadProvider(state.thread))?.methods?.includes('thread/items/read')) {
      if (!state.connected) throw new Error('Connect to load the pinned message.');
      try {
        const result = await rpc('thread/items/read', { threadId: state.thread.id, turnId: pin.turnId, itemIds: [pin.itemId] });
        if (!current()) return;
        if (!Array.isArray(result.data)) throw new Error('Invalid pinned-message response.');
        const entry = result.data.find(entry => entry.turnId === pin.turnId && entry.item?.id === pin.itemId);
        if (!entry) throw new Error('This pinned message is no longer in the conversation. You can unpin it.');
        if (!find()) renderPinnedItem(entry, pin);
        operation.source = 'direct';
      } catch (error) {
        if (!current()) return;
        if (!/unknown (?:variant|method)|method.*not found|not support|unsupported.*(?:method|operation)|only.*paginated|legacy/i.test(error.message)) throw error;
        trace('pin.jump.fallback', { threadId: state.thread.id, turnId: pin.turnId, error: error.message });
      }
    }
    const seen = new Set();
    while ((!find() || context && find().pinContext) && state.turnCursor && !seen.has(state.turnCursor)) {
      if (!state.connected) throw new Error('Connect to load the pinned message.');
      operation.source = 'pages'; operation.count++;
      seen.add(state.turnCursor); await loadOlderTurns();
      if (!current()) return;
    }
    const record = find();
    if (!record) throw new Error('This pinned message is no longer in the conversation. You can unpin it.');
    if (record.pinContext) showPinContext(record); else hidePinContext();
    record.element.tabIndex = -1; record.element.focus({ preventScroll: true });
    setTimelineFollowing(false, record.element);
    $('timeline').scrollTop += record.element.getBoundingClientRect().top - $('timeline').getBoundingClientRect().top - 12;
    record.element.classList.add('pinned-target');
    setTimeout(() => record.element.classList.remove('pinned-target'), 1800);
    trace('pin.jump.completed', { threadId: state.thread.id, turnId: pin.turnId, source: operation.source, count: operation.count, durationMs: Math.round(performance.now() - operation.started) });
  } catch (error) { if (current()) throw error; }
  finally { if (pinnedMessages.jumping === operation) { pinnedMessages.jumping = null; if (pinnedMessages.context) pinnedMessages.context.querySelector('.load-pin-context').disabled = !state.turnCursor; renderMessagePins(); } }
}
let conversationFind;
function closeFind() {
  clearTimeout(conversationFind?.timer);
  conversationFind = null;
  $('find-bar').hidden = true;
  CSS.highlights.delete('conversation-match');
  CSS.highlights.delete('conversation-current');
}
function openFind() {
  if (!state.thread || document.querySelector('dialog[open]')) return;
  if (!conversationFind) {
    conversationFind = { selection: state.selection, older: new Map(), results: [], index: 0, count: 0 };
    $('find-bar').hidden = false;
    $('find-text').value = '';
    updateFindCount(conversationFind);
  }
  $('find-text').focus(); $('find-text').select();
}
function updateFindCount(search) {
  const count = search.count;
  $('find-prev').disabled = $('find-next').disabled = !count;
  const status = search.error || (search.loading ? 'Searching…' : state.offlineHistory ? 'Loaded only' : '');
  $('find-count').textContent = [count ? (search.index + 1) + ' of ' + count : search.term && !status ? 'No matches' : '', status].filter(Boolean).join(' · ');
}
function findBody(body) {
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let text = '';
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.length || node.parentElement.closest('button, form')) continue;
    nodes.push({ node, start: text.length });
    text += node.data;
  }
  return { text, nodes };
}
function matchRange(nodes, start, end) {
  const first = nodes.findLast(part => part.start <= start);
  const last = nodes.findLast(part => part.start < end);
  const range = new Range();
  range.setStart(first.node, start - first.start);
  range.setEnd(last.node, end - last.start);
  return range;
}
function addFindMatches(search, entry, { text, nodes }) {
  const start = search.count;
  while (search.pattern.test(text)) {
    search.count++;
    const end = search.pattern.lastIndex;
    if (nodes && search.highlights.size < 2000) {
      const range = matchRange(nodes, end - search.term.length, end);
      search.highlights.add(range);
      entry.ranges.push(range);
    }
  }
  // Keep one result per message. Resolve the selected occurrence on demand.
  if (search.count === start) return;
  const group = { entry, text, start, count: search.count - start };
  search.results.push(group);
  return group;
}
function findGroup(search) {
  return search.results.findLast(group => group.start <= search.index);
}
async function findPage(search, cursor) {
  const page = await readTimelinePage({ threadId: state.thread.id, cursor, limit: olderTurnLimit, sortDirection: 'desc', itemsView: 'full' }, { messagesOnly: true });
  if (conversationFind !== search || state.selection !== search.selection) return;
  if (historyReset(state.historyView, pageHistoryEpoch(page))) throw new Error('History changed. Reopen search.');
  return page;
}
async function selectMatch(search, delta = 0, loadedPage, scroll = true) {
  if (!search?.count || search.term !== $('find-text').value) return;
  search.index = (search.index + delta + search.count) % search.count;
  const match = findGroup(search), { itemId, turnId, cursor } = match.entry;
  const occurrence = search.index - match.start;
  const current = () => {
    const selected = findGroup(search);
    return conversationFind === search && state.selection === search.selection && search.term === $('find-text').value &&
      selected?.entry.itemId === itemId && search.index - selected.start === occurrence;
  };
  updateFindCount(search);
  try {
    let record = state.items.get(itemId);
    if (!scroll && !record?.element.isConnected) return;
    if (!record && cursor) {
      const page = loadedPage || await findPage(search, cursor);
      if (!current()) return;
      const turn = page.data.find(turn => turn.id === turnId);
      const item = turn?.items.find(item => item.id === itemId);
      if (item) record = state.items.get(itemId) || renderPinnedItem({ item, turnId, startedAtMs: turn.startedAtMs, completedAtMs: turn.completedAtMs }, match.entry, 'Search result');
    }
    if (!record || record.turnId !== turnId) throw new Error('Message changed. Reopen search.');
    if (scroll) {
      if (record.pinContext) showPinContext(record); else hidePinContext();
    }
    const { text, nodes } = findBody(record.body);
    const pattern = new RegExp(search.pattern);
    for (let i = 0; i <= occurrence; i++) pattern.test(match.text);
    const end = pattern.lastIndex, start = end - search.term.length;
    if (text.slice(start, end).search(search.pattern) !== 0) throw new Error('Message changed. Reopen search.');
    const range = matchRange(nodes, start, end);
    const active = new Highlight(range);
    active.priority = 1;
    CSS.highlights.set('conversation-current', active);
    if (!scroll) return;
    setTimelineFollowing(false, record.element);
    const timeline = $('timeline');
    timeline.scrollTop += range.getBoundingClientRect().top - timeline.getBoundingClientRect().top - timeline.clientHeight / 3;
  } catch (error) { if (current()) $('find-count').textContent = error.message; }
}
async function scanOlderMessages(search) {
  const seen = new Set();
  try {
    let batchStart = performance.now();
    for (const { entry, text } of search.older.values()) {
      if (!search.loaded.has(entry.itemId)) {
        const before = search.count;
        addFindMatches(search, entry, { text });
        if (!before && search.count) void selectMatch(search);
      }
      if (performance.now() - batchStart >= 8) {
        updateFindCount(search);
        await new Promise(resolve => setTimeout(resolve, 0));
        if (conversationFind !== search) return;
        batchStart = performance.now();
      }
    }
    while (search.cursor && conversationFind === search && state.connected) {
      const cursor = search.cursor;
      if (seen.has(cursor)) throw new Error('History changed. Reopen search.');
      seen.add(cursor);
      const page = await findPage(search, cursor);
      if (!page) return;
      const before = search.count;
      for (const turn of page.data) for (const item of [...turn.items].reverse()) {
        if (!['agentMessage', 'userMessage', 'plan', 'exitedReviewMode'].includes(item.type) || search.older.has(item.id) || search.loaded.has(item.id)) continue;
        const text = item.type === 'userMessage' ? userPromptText(item, '') : renderMarkdown(marked.lexer(item.review || item.text || '', { ...markdownOptions }), false, true);
        const entry = { turnId: turn.id, itemId: item.id, cursor };
        search.older.set(item.id, { entry, text });
        addFindMatches(search, entry, { text });
      }
      search.cursor = page.nextCursor ?? null;
      if (!before && search.count) void selectMatch(search, 0, page);
      updateFindCount(search);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  } catch (error) { search.error = error.message; }
  finally {
    search.loading = false;
    if (conversationFind === search) updateFindCount(search);
  }
}
function indexLoadedMessages(search) {
  const cached = search.loaded;
  search.loaded = new Map();
  for (const [id, entry] of cached || []) {
    const record = state.items.get(id);
    if (entry.item === record?.item && !record.element.hidden && record.element.isConnected) continue;
    for (const range of entry.ranges) search.highlights.delete(range);
    cached.delete(id);
  }
  for (const element of [...$('messages').querySelectorAll('.message[data-item-id]')].reverse()) {
    const id = element.dataset.itemId, record = state.items.get(id);
    if (!record || record.element.hidden) continue;
    let entry = cached?.get(id);
    if (!entry) {
      entry = { item: record.item, ranges: [] };
      entry.group = addFindMatches(search, { itemId: id, turnId: record.turnId, ranges: entry.ranges }, findBody(record.body));
    } else if (entry.group) {
      entry.group.start = search.count;
      search.count += entry.group.count;
      search.results.push(entry.group);
    }
    search.loaded.set(id, entry);
  }
}
function refreshFind() {
  const search = conversationFind;
  if (!search?.pattern || state.loading || search.term !== $('find-text').value) return;
  const selected = findGroup(search), previous = search.results;
  const occurrence = selected && search.index - selected.start;
  search.results = []; search.count = 0;
  indexLoadedMessages(search);
  for (const group of previous) {
    if (!group.entry.cursor || search.loaded.has(group.entry.itemId)) continue;
    group.start = search.count;
    search.results.push(group);
    search.count += group.count;
  }
  const kept = selected && search.results.find(group => group.entry.itemId === selected.entry.itemId);
  search.index = kept ? kept.start + Math.min(occurrence, kept.count - 1) : 0;
  updateFindCount(search);
  if (selected && selected === kept) return;
  CSS.highlights.delete('conversation-current');
  void selectMatch(search, 0, undefined, false);
}
function runFind() {
  if (!conversationFind) return;
  clearTimeout(conversationFind.timer);
  const { selection, older, cursor } = conversationFind;
  const search = conversationFind = { selection, older, cursor, term: $('find-text').value, results: [], index: 0, count: 0 };
  CSS.highlights.delete('conversation-current');
  CSS.highlights.delete('conversation-match');
  if (!search.term) return updateFindCount(search);
  if (state.loading) { $('find-count').textContent = 'Loading…'; return; }
  if (cursor === undefined) search.cursor = state.turnCursor;
  search.pattern = new RegExp(RegExp.escape(search.term), 'giu');
  search.highlights = new Highlight();
  CSS.highlights.set('conversation-match', search.highlights);
  indexLoadedMessages(search);
  updateFindCount(search);
  void selectMatch(search);
  if (search.older.size || search.cursor && state.connected) {
    search.loading = true;
    updateFindCount(search);
    void scanOlderMessages(search);
  }
}
$('open-find').onclick = openFind;
$('close-find').onclick = closeFind;
$('find-text').oninput = () => {
  clearTimeout(conversationFind.timer);
  conversationFind.timer = setTimeout(runFind, 150);
};
$('find-next').onclick = () => selectMatch(conversationFind, 1);
$('find-prev').onclick = () => selectMatch(conversationFind, -1);
document.addEventListener('keydown', event => {
  if (event.isComposing || !conversationFind && !event.metaKey && !event.ctrlKey || document.querySelector('dialog[open]')) return;
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f' && state.thread) {
    event.preventDefault(); openFind();
  } else if (conversationFind && event.key === 'Escape' && event.target.closest('#find-bar, #timeline')) {
    event.preventDefault(); closeFind();
  } else if (event.target === $('find-text') && event.key === 'Enter') {
    event.preventDefault();
    if (conversationFind.term !== $('find-text').value) runFind();
    else void selectMatch(conversationFind, event.shiftKey ? -1 : 1);
  }
});
function matchesThreadTitle(thread, search) { return matchesTitleText(titleOf(thread), search); }
function sidebarThreads(search, includeHidden = false) {
  const threads = new Map(state.pinnedThreads);
  const add = rows => { for (const thread of rows) threads.set(thread.id, thread); };
  if (search) {
    const result = state.threadSearch?.term === search ? state.threadSearch : null;
    const preview = pendingThreadSearch?.generation === state.listGeneration && pendingThreadSearch.term === search ? pendingThreadSearch.titles : null;
    const matches = thread => includeHidden || matchesThreadTitle(thread, search);
    add(searchCatalog.filter(matches));
    add(state.threads.filter(matches));
    if (result?.titles) add(result.titles.values());
    if (preview) add(preview.values());
    if (result) add(state.threads.filter(thread => result.ids.has(thread.id)));
  } else add(state.threads);
  return threads;
}
function restoreSidebar() {
  state.sidebarPreview = readSidebarSnapshot();
  projects.collapsed.clear();
  const machine = accessKey();
  try {
    const collapsed = JSON.parse(localStorage.getItem(machine + ':collapsed-projects') || '[]');
    if (Array.isArray(collapsed)) projects.collapsed = new Set(collapsed.filter(id => typeof id === 'string'));
  } catch {}
}
const sidebarSnapshotKey = () => accessKey() + ':sidebar-v1';
function readSidebarSnapshot() {
  try {
    const snapshot = JSON.parse(localStorage.getItem(sidebarSnapshotKey()));
    const validRow = row => typeof row?.id === 'string' && typeof row.name === 'string';
    if (snapshot && [snapshot.threads, snapshot.pinned, snapshot.projects].every(rows => Array.isArray(rows) && rows.every(validRow))) {
      const archived = new Set(preferences.archivedThreads?.[accessKey()]);
      if (archived.size) removeSidebarSnapshotRows(snapshot, archived);
      if (snapshot.pinned.length) {
        const pinned = new Map(snapshot.pinned.map(thread => [thread.id, thread]));
        snapshot.threads = snapshot.threads.map(thread => pinned.get(thread.id) ?? thread);
      }
      return snapshot;
    }
  } catch {}
  return null;
}
const sidebarThread = thread => ({ id: thread.id, name: titleOf(thread).slice(0, 300), projectId: thread.projectId || null, createdAt: thread.createdAt });
function writeSidebarSnapshot(snapshot) {
  const key = sidebarSnapshotKey(), value = JSON.stringify(snapshot);
  if (localStorage.getItem(key) !== value) localStorage.setItem(key, value);
}
function updateSidebarSnapshot(update) {
  try {
    if (state.sidebarPreview) update(state.sidebarPreview);
    const snapshot = readSidebarSnapshot();
    if (snapshot) { update(snapshot); writeSidebarSnapshot(snapshot); }
  } catch (error) { trace('threads.cache.failed', { error: error.message }); }
}
function removeSidebarSnapshotRows(snapshot, ids) {
  snapshot.threads = snapshot.threads.filter(row => !ids.has(row.id));
  snapshot.pinned = snapshot.pinned.filter(row => !ids.has(row.id));
}
function removeArchivedSidebarRows(archived) {
  machineView?.forget(archived);
  state.listGeneration++;
  state.threads = state.threads.filter(thread => !archived.has(thread.id));
  searchCatalog = searchCatalog.filter(thread => !archived.has(thread.id));
  for (const id of archived) {
    state.threadSearch?.titles?.delete(id);
    state.threadSearch?.ids.delete(id);
    state.pinnedIds.delete(id); state.pinnedThreads.delete(id);
  }
  updateSidebarSnapshot(snapshot => removeSidebarSnapshotRows(snapshot, archived));
}
function sidebarPins(preview) {
  const cached = new Map(preview?.pinned.map(row => [row.id, row]));
  return [...state.pinnedIds].map(id => {
    const thread = state.pinnedThreads.get(id);
    return thread ? sidebarThread(thread) : cached.get(id);
  }).filter(Boolean).slice(0, 100);
}
function saveSidebar(preview, listed) {
  try {
    if (preview) {
      const unresolved = thread => !listed.has(thread.id) && !state.pinnedThreads.has(thread.id);
      const threads = preview.threads.filter(unresolved);
      const pinned = preview.pinned.filter(unresolved);
      const retained = threads.length || pinned.length || preview.projects.length ? { ...preview, threads, pinned } : null;
      if (state.sidebarPreview === preview) state.sidebarPreview = retained;
      preview = retained;
    }
    const merge = (live, cached, limit) => {
      const ids = new Set(live.map(row => row.id));
      return live.concat(cached?.filter(row => !ids.has(row.id)) || []).slice(0, limit);
    };
    writeSidebarSnapshot({
      threads: merge(state.threads.slice(0, 500).map(sidebarThread), preview?.threads, 500),
      pinned: sidebarPins(preview),
      projects: merge(projects.data.slice(0, 100).map(({ id, name }) => ({ id, name: name.slice(0, 300) })), preview?.projects, 100)
    });
  } catch (error) { trace('threads.cache.failed', { error: error.message }); }
}
function previewPinsPending() {
  for (const id of state.pinnedIds) if (!state.pinnedThreads.has(id)) return true;
  return false;
}
function retainSidebarPreview(filters, pages, results, fullRefresh) {
  const unavailable = new Set(state.options?.agents?.filter(agent =>
    agent.enabled !== false && (agent.connected === false || agent.available === false)).map(agent => agent.id));
  const projectsFailed = projects.catalogFresh === false;
  const incomplete = !fullRefresh || projectsFailed || unavailable.size || previewPinsPending() || pages.some(page => page.errors.length);
  const preview = state.sidebarPreview || (incomplete ? readSidebarSnapshot() : null);
  if (!preview) return;
  const projectIds = new Set(projects.data.map(project => project.id));
  const failures = new Map(filters.map((id, index) => [id, results[index].status === 'rejected' ? null : pages[index].errors]));
  const needsRefresh = thread => {
    const provider = threadProvider(thread);
    if (agentMetadata(provider)?.enabled === false) return false;
    if (unavailable.has(provider)) return true;
    if (thread.projectId && !projectIds.has(thread.projectId) && projectsFailed) return true;
    const errors = failures.get(projectIds.size ? thread.projectId || null : null);
    return !errors || errors.some(error => !error.provider || error.provider === provider);
  };
  const threads = preview.threads.filter(needsRefresh);
  const pinned = preview.pinned.filter(thread => state.pinnedIds.has(thread.id) && agentMetadata(threadProvider(thread))?.enabled !== false && !state.pinnedThreads.has(thread.id));
  const cachedProjects = preview.projects.filter(project => !projectIds.has(project.id)
    && agentMetadata(identityProvider(project.id))?.enabled !== false
    && (projectsFailed || unavailable.has(identityProvider(project.id))));
  const retained = threads.length || pinned.length || cachedProjects.length ? { threads, pinned, projects: cachedProjects, partial: true } : null;
  state.sidebarPreview = retained;
  return retained;
}
function canReadSidebarThread(thread) {
  const provider = threadProvider(thread), agent = agentMetadata(provider);
  return agent?.enabled !== false && agent?.available !== false && agent?.connected !== false && supports('thread/read', provider);
}
function nextThreadNavigation() {
  pendingThreadSelection = null;
  threadNavigation++;
  if (threadLookup) {
    trace('thread.lookup.canceled', { threadId: threadLookup.threadId });
    finishThreadLookup();
  }
  return threadNavigation;
}
function finishThreadLookup() {
  const { options, selection, refresh } = threadLookup;
  threadLookup = null;
  updateBusy();
  // Give successful navigation a chance to select its destination first.
  if (refresh) setTimeout(() => {
    if (options === state.options && selection === state.selection) refreshReopenedDrafts(refresh.threadId, refresh.completedTurn);
  }, 0);
}
function openingConversation() {
  return Boolean(threadLookup && threadLookup.options === state.options && threadLookup.selection === state.selection && state.connected);
}
function timelineSelection() {
  const selection = document.getSelection();
  if (selection?.isCollapsed !== false) return null;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  if (!$('timeline').contains(anchorNode) && !$('timeline').contains(focusNode)) return null;
  return [anchorNode, anchorOffset, focusNode, focusOffset];
}
function cancelNavigationForDisclosureSelection() {
  const press = disclosurePress;
  if (press?.navigation !== threadNavigation) return;
  if (timelineSelection()?.some((value, index) => value !== press.selection?.[index])) nextThreadNavigation();
}
function finishDisclosurePress(press) {
  if (!press || disclosurePress !== press) return;
  cancelNavigationForDisclosureSelection();
  disclosurePress = null;
  press.release();
  resumeSidebarSelection();
}
async function readThreadForNavigation(threadId, navigation) {
  const lookup = threadLookup = { options: state.options, selection: state.selection, threadId };
  trace('thread.lookup.started', { threadId, previousThreadId: state.thread?.id });
  updateBusy();
  try { return await readThreadMetadata(threadId); }
  finally {
    while (navigation === threadNavigation && disclosurePress?.navigation === navigation) await disclosurePress.finished;
    if (threadLookup === lookup) finishThreadLookup();
  }
}
function matchesThreadRead(result, id) {
  return Boolean(result?.thread?.id && (result.thread.id === id || result.requestedThreadId === id));
}
async function selectSidebarThread(thread, focusPrompt = false) {
  const navigation = nextThreadNavigation();
  const focusComposer = (id = thread.id) => {
    const focused = $('threads').ownerDocument.activeElement?.closest('#threads .thread')?.dataset.threadId;
    if (navigation === threadNavigation && focusPrompt && !api.mobile && state.thread?.id === id && !$('prompt').disabled
      && !document.querySelector('dialog[open]') && document.getSelection()?.isCollapsed !== false && (focused === id || focused === thread.id)) {
      $('prompt').focus({ preventScroll: true });
    }
  };
  if (state.archiving?.threadId === thread.id) return;
  if (state.thread?.id === thread.id && !state.historyLoadFailed) { machineView?.visit(); focusComposer(); return; }
  if (state.commandBusy) {
    pendingThreadSelection = { thread, options: state.options, focusPrompt };
    return;
  }
  const liveThread = (id = thread.id) => sidebarThreads($('search').value.trim().toLowerCase(), true).get(id);
  let current = liveThread(), prefetched;
  if (!current && state.connected) {
    if (!canReadSidebarThread(thread)) return;
    const { options, selection } = state;
    const stillSelected = () => navigation === threadNavigation && state.options === options && state.selection === selection
      && state.connected && state.archiving?.threadId !== thread.id && !preferences.archivedThreads?.[accessKey()]?.includes(thread.id);
    try {
      prefetched = await readThreadForNavigation(thread.id, navigation);
      if (!stillSelected()) return;
      if (!matchesThreadRead(prefetched, thread.id)) throw new Error('Could not load this conversation.');
    } catch (error) {
      if (stillSelected()) showError(error);
      return;
    }
    const id = prefetched.thread.id;
    if (preferences.archivedThreads?.[accessKey()]?.includes(id) || state.archiving?.threadId === id) return;
    current = liveThread(id);
    const refreshSidebar = !current || id !== thread.id;
    if (current) prefetched = null;
    else {
      current = prefetched.thread;
      state.threads = [...state.threads, current];
      if (state.pinnedIds.has(current.id)) state.pinnedThreads.set(current.id, current);
    }
    if (refreshSidebar) {
      saveSidebar(state.sidebarPreview, new Set([thread.id, id]));
      renderThreads();
    }
    if (state.thread?.id === id && !state.historyLoadFailed) { focusComposer(id); return; }
    if (state.commandBusy) {
      pendingThreadSelection = { thread: current, options: state.options, focusPrompt };
      return;
    }
  }
  const target = current || thread;
  const opening = openThread(target, false, false, { prefetched });
  const selection = state.selection;
  return opening.then(() => { if (selection === state.selection) focusComposer(target.id); })
    .catch(error => showError(error, { threadId: target.id, kind: 'history' }));
}
function resumeSidebarSelection() {
  const pending = pendingThreadSelection;
  if (!pending || disclosurePress || state.commandBusy) return;
  queueMicrotask(() => {
    if (pendingThreadSelection !== pending || disclosurePress || state.commandBusy) return;
    if (pending.options === state.options) return selectSidebarThread(pending.thread, pending.focusPrompt);
    pendingThreadSelection = null;
  });
}
function releaseThreadPress(press) {
  if (!press || threadPress !== press) return;
  press.listeners.abort();
  threadPress = null;
  if (threadDrag.renderPending) renderThreads();
}
function reconcileChildren(parent, children) {
  if (parent.children.length === children.length && children.every((child, index) => parent.children[index] === child)) return false;
  const keep = new Set(children);
  for (const child of [...parent.children]) if (!keep.has(child)) child.remove();
  let next = parent.firstElementChild;
  for (const child of children) {
    if (child === next) next = next.nextElementSibling;
    else {
      if (child.parentNode === parent) moveThreadRow(parent, child, next);
      else parent.insertBefore(child, next);
    }
  }
  return true;
}
const sidebarRecentHeading = Symbol(), sidebarEmpty = Symbol();
let sidebarRows = new Map(), sidebarGroups = new Map();
function renderThreads() {
  if (threadDrag.source || threadPress && threadPress.options === state.options) { threadDrag.renderPending = true; return; }
  threadDrag.renderPending = false;
  const list = $('threads');
  const focused = list.contains(list.ownerDocument.activeElement) ? list.ownerDocument.activeElement : null;
  const focusedThread = focused?.closest('.thread')?.dataset.threadId;
  const children = [], rows = new Map(), groups = new Map();
  const section = (key, signature, build) => {
    let entry = sidebarGroups.get(key);
    if (entry?.signature !== signature) entry = { ...build(), signature };
    groups.set(key, entry);
    children.push(entry.element);
    return entry;
  };
  const search = $('search').value.trim().toLowerCase();
  if (!state.connected && (search || state.threadSearch)) {
    const empty = document.createElement('p');
    empty.className = 'muted list-empty';
    empty.textContent = 'Connect to search conversations.';
    reconcileChildren(list, [empty]);
    sidebarRows.clear(); sidebarGroups.clear();
    $('more-threads').hidden = true;
    return;
  }
  const result = state.threadSearch?.term === search ? state.threadSearch : null;
  const titleMatches = thread => matchesThreadTitle(thread, search);
  const matchesSearch = thread => !search || result?.ids.has(thread.id) || titleMatches(thread);
  const byMatch = (a, b) => Number(titleMatches(b)) - Number(titleMatches(a));
  const preview = !search && state.sidebarPreview;
  const initialPreview = preview && !preview.partial;
  const liveProjects = new Set(projects.data.map(project => project.id));
  const visibleProjects = initialPreview ? preview.projects : preview ? [...projects.data, ...preview.projects.filter(project => !liveProjects.has(project.id))] : projects.data;
  let pinnedIds = initialPreview ? new Set(preview.pinned.map(thread => thread.id)) : state.pinnedIds;
  const projectIds = new Set(visibleProjects.map(project => project.id));
  const listed = initialPreview ? new Map() : sidebarThreads(search);
  const cachedRows = preview ? new Set() : null;
  if (preview) for (const thread of [...preview.threads, ...preview.pinned]) if (!listed.has(thread.id)) {
    listed.set(thread.id, thread); cachedRows.add(thread.id);
  }
  const links = sessionLinks().index;
  if (links.size) {
    pinnedIds = new Set(pinnedIds);
    for (const [id, group] of links) {
      const current = group.parts.at(-1).id;
      if (id === current || handoffBusy(id)) continue;
      if (!listed.has(current) && !group.archived) continue;
      listed.delete(id);
      if (pinnedIds.delete(id) && !group.archived) pinnedIds.add(current);
    }
  }
  const available = [...listed.values()];
  const pinned = [...pinnedIds].map(id => listed.get(id) || { id, preview: state.failedPins.has(id) ? 'Could not load conversation' : 'Loading conversation…' }).filter(thread => !projectIds.has(thread.projectId) && matchesSearch(thread));
  const recent = (search || preview ? available : state.threads).filter(thread => listed.has(thread.id) && !pinnedIds.has(thread.id) && !projectIds.has(thread.projectId) && matchesSearch(thread));
  if (search) { pinned.sort(byMatch); recent.sort(byMatch); }
  const row = thread => {
    const projectId = thread.projectId || null;
    const cached = Boolean(cachedRows?.has(thread.id));
    const titleMatch = Boolean(search) && titleMatches(thread);
    const signature = JSON.stringify([projectId, cached, titleMatch]);
    let entry = sidebarRows.get(thread.id);
    if (entry?.signature !== signature) {
      const container = document.createElement('div'); container.className = 'thread-row';
      const button = document.createElement('button'); button.className = 'thread'; button.dataset.threadId = thread.id;
      const name = document.createElement('strong'); button.append(name);
      const pin = document.createElement('button'); pin.className = 'pin-thread'; pin.innerHTML = pinIcon;
      entry = { signature, container, button, name, pin };
      if (!cached) button.oncontextmenu = event => { event.preventDefault(); showThreadMenu(entry.thread, event.clientX, event.clientY); };
      button.onclick = event => {
        button.focus({ preventScroll: true });
        return selectSidebarThread(entry.thread, event?.detail > 0);
      };
      button.ondragstart = event => {
        const { id: threadId } = entry.thread;
        if (!state.connected || !button.draggable || threadDrag.pending.has(queueKey(threadId)) || state.archiving?.threadId === threadId || !event.dataTransfer) { event.preventDefault(); return; }
        clearThreadDrag();
        clearProjectDrag();
        const searchGroups = list.querySelectorAll('[data-search-hidden]');
        threadDrag.source = { threadId, projectId, titleMatch, button, searchGroups, options: state.options, token: crypto.randomUUID() };
        event.dataTransfer.setData(threadDrag.type, threadDrag.source.token);
        event.dataTransfer.setData('text/plain', button.title); event.dataTransfer.effectAllowed = 'move';
        button.classList.add('dragging'); $('thread-menu').hidden = true;
        for (const group of searchGroups) group.hidden = false;
      };
      button.ondragend = clearThreadDrag;
      if (!cached && projectId) bindThreadOrder(container, thread, titleMatch);
      pin.onclick = () => togglePin(entry.thread).catch(showError);
      container.append(button, pin);
    }
    entry.thread = thread;
    rows.set(thread.id, entry);
    const { container, button, name, pin } = entry;
    const title = displayedTitle(thread), selected = state.thread?.id === thread.id;
    const isPinned = pinnedIds.has(thread.id), draggable = !cached && state.connected && !threadDrag.orderPending.has(threadOrderKey(projectId));
    const disabled = cached && (state.connected
      ? initialPreview || !projectId || liveProjects.has(projectId) || !canReadSidebarThread(thread)
      : !canUseOffline());
    const pinDisabled = cached || !state.connected || state.pinning.has(thread.id) || state.archiving?.threadId === thread.id;
    if (button.title !== title) { button.title = title; name.textContent = title; }
    if (button.disabled !== Boolean(disabled)) button.disabled = Boolean(disabled);
    if (button.draggable !== draggable) button.draggable = draggable;
    if (button.getAttribute('aria-current') !== String(selected)) {
      button.classList.toggle('selected', selected); button.setAttribute('aria-current', String(selected));
    }
    if (pin.title === '' || pin.getAttribute('aria-pressed') !== String(isPinned)) {
      container.classList.toggle('pinned-thread', isPinned); pin.classList.toggle('pinned', isPinned);
      pin.title = isPinned ? 'Unpin conversation' : 'Pin conversation';
      pin.setAttribute('aria-pressed', String(isPinned));
    }
    const pinLabel = `${pin.title}: ${title}`;
    if (pin.getAttribute('aria-label') !== pinLabel) pin.setAttribute('aria-label', pinLabel);
    if (pin.disabled !== pinDisabled) pin.disabled = pinDisabled;
    return container;
  };
  children.push(...pinned.map(row));
  const projectMembers = new Map();
  for (const thread of available) if (projectIds.has(thread.projectId) && matchesSearch(thread)) {
    if (!projectMembers.has(thread.projectId)) projectMembers.set(thread.projectId, []);
    projectMembers.get(thread.projectId).push(thread);
  }
  let hasProjectGroups = false;
  for (const project of visibleProjects) {
    const cached = Boolean(initialPreview) || !liveProjects.has(project.id);
    const members = projectMembers.get(project.id) || [];
    const pending = !cached && threadDrag.orderPending.get(threadOrderKey(project.id));
    if (pending) pending.previousIds = sortProjectThreads([...members], project.id).map(thread => thread.id);
    const hiddenBySearch = Boolean(search && !members.length);
    const collapsed = !search && projects.collapsed.has(project.id);
    if (!hiddenBySearch) hasProjectGroups = true;
    const { element, conversations, toggle, arrow, create, map, empty, more } = section(project.id, JSON.stringify([project, cached]), () => {
      const group = document.createElement('section'); group.className = 'project-group'; group.dataset.projectId = project.id;
      if (!cached && !project.needsFolder) bindThreadDrop(group, project.id);
      const header = document.createElement('div'); header.className = 'project-heading';
      if (!cached && !project.needsFolder) bindProjectDrag(group, header, project);
      if (!cached) header.oncontextmenu = event => { event.preventDefault(); showProjectMenu(project, event.clientX, event.clientY); };
      const toggle = document.createElement('button'); toggle.className = 'project-toggle'; toggle.title = project.roots?.map(root => root.path).join('\n') || '';
      const arrow = document.createElement('span'); arrow.className = 'project-arrow'; arrow.setAttribute('aria-hidden', 'true');
      arrow.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="m6 4 4 4-4 4"/></svg>';
      const name = document.createElement('strong'); name.textContent = project.name; toggle.append(arrow, name);
      toggle.onclick = () => {
        if (projects.collapsed.has(project.id)) projects.collapsed.delete(project.id); else projects.collapsed.add(project.id);
        localStorage.setItem(accessKey() + ':collapsed-projects', JSON.stringify([...projects.collapsed])); renderThreads();
      };
      const create = document.createElement('button'); create.className = 'project-new'; create.title = `New conversation in ${project.name}`; create.setAttribute('aria-label', create.title);
      create.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
      create.onclick = () => startProject(project);
      const menu = document.createElement('button'); menu.className = 'project-menu-button'; menu.textContent = '⋯';
      menu.title = `Manage ${project.name}`; menu.setAttribute('aria-label', menu.title); menu.setAttribute('aria-haspopup', 'menu');
      menu.onclick = event => { event.stopPropagation(); const rect = menu.getBoundingClientRect(); showProjectMenu(project, rect.left, rect.bottom); };
      header.append(toggle);
      if (!cached) header.append(menu, create);
      group.append(header);
      const conversations = document.createElement('div'); conversations.className = 'project-threads';
      let map;
      if (project.needsFolder) {
        map = document.createElement('button'); map.className = 'project-more'; map.textContent = 'Choose folder on this computer…';
        map.onclick = () => chooseSharedProjectFolder(project).catch(showError);
      }
      const empty = document.createElement('p'); empty.className = 'project-empty'; empty.textContent = 'No conversations yet';
      const more = document.createElement('button'); more.className = 'project-more'; more.textContent = 'Load more conversations';
      more.onclick = () => loadMoreConversations(more, project.id);
      group.append(conversations);
      return { element: group, conversations, toggle, arrow, create, map, empty, more };
    });
    element.hidden = hiddenBySearch;
    element.toggleAttribute('data-search-hidden', hiddenBySearch);
    conversations.hidden = collapsed;
    if (toggle.getAttribute('aria-expanded') !== String(!collapsed)) toggle.setAttribute('aria-expanded', String(!collapsed));
    arrow.classList.toggle('expanded', !collapsed);
    create.disabled = !state.connected || state.sending || Boolean(state.commandBusy);
    if (!cached && !project.needsFolder) element.firstElementChild.draggable = state.connected;
    const projectRows = [];
    if (!collapsed) {
      sortProjectThreads(members, project.id, pending?.order, pinnedIds);
      if (search) members.sort(byMatch);
      if (map) projectRows.push(map);
      projectRows.push(...members.map(row));
      const hasMore = !cached && !search && projects.cursors.get(project.id);
      if (!members.length && !search && !map && !hasMore) projectRows.push(empty);
      if (hasMore) projectRows.push(more);
    }
    reconcileChildren(conversations, projectRows);
  }
  const heading = text => {
    const label = document.createElement('div'); label.className = 'list-heading thread-group'; label.textContent = text;
    return label;
  };
  if (visibleProjects.length) {
    const { element, label, hint } = section(null, Boolean(initialPreview), () => {
      const element = document.createElement('section'); element.className = 'other-conversations'; element.setAttribute('aria-label', 'Other conversations');
      if (!initialPreview) bindThreadDrop(element, null);
      const hint = document.createElement('p'); hint.className = 'project-empty'; hint.textContent = 'Drop conversations here';
      return { element, label: heading('OTHER CONVERSATIONS'), hint };
    });
    element.hidden = Boolean(search && !recent.length);
    element.toggleAttribute('data-search-hidden', element.hidden);
    const otherRows = [label, ...recent.map(row)];
    if (!recent.length && !pinned.length && !search) otherRows.push(hint);
    reconcileChildren(element, otherRows);
  } else {
    if (recent.length && pinned.length) section(sidebarRecentHeading, '', () => ({ element: heading('RECENT') }));
    children.push(...recent.map(row));
  }
  if (!recent.length && !pinned.length && !hasProjectGroups && !state.threadCursor && $('search-progress').hidden) {
    section(sidebarEmpty, state.connected, () => {
      const element = document.createElement('p');
      element.className = 'muted list-empty';
      element.textContent = state.connected ? 'No conversations found. Start a new one.' : 'Connect to see your conversations.';
      return { element };
    });
  }
  reconcileChildren(list, children);
  sidebarRows = rows; sidebarGroups = groups;
  if (focusedThread && list.ownerDocument.activeElement !== focused) {
    const target = focused.isConnected ? focused : rows.get(focusedThread)?.button;
    target?.focus({ preventScroll: true });
  }
  $('more-threads').hidden = Boolean(initialPreview) || !state.threadCursor || !$('search-progress').hidden;
  renderThreadIndicators();
  if (!initialPreview) {
    refreshDraftIndicators();
    // ZCode's catalog has no original prompt. Wait for the conversation to open.
    for (const thread of available) if (threadProvider(thread) !== 'zcode') requestTitle(thread);
  }
}

async function loadProjects() {
  projects.catalogFresh = false;
  if (!supportsAny('project/list')) { projects.data = []; projects.catalogFresh = true; return true; }
  const generation = ++projects.generation; const options = state.options;
  const data = [], errors = [], providers = new Set(); let cursor = null;
  do {
    const page = await rpc('project/list', { limit: 100, cursor, sortKey: 'position', sortDirection: 'asc' });
    data.push(...page.data); errors.push(...page.errors || []);
    for (const provider of page.providers ?? page.data.map(project => identityProvider(project.id))) providers.add(provider);
    cursor = page.nextCursor;
  } while (cursor && state.options === options && generation === projects.generation);
  if (state.options !== options || generation !== projects.generation) return false;
  const failed = new Set(errors.map(error => error.provider));
  for (const project of projects.data) if (failed.has(identityProvider(project.id)) && !data.some(entry => entry.id === project.id)) data.push(project);
  reportProviderErrors(errors, 'project/list', providers);
  projects.data = data;
  projects.catalogFresh = !errors.length;
  if (!data.some(project => project.id === projects.selected)) projects.selected = null;
  for (const id of projects.expanded) if (!data.some(project => project.id === id)) projects.expanded.delete(id);
  return true;
}
async function refreshProjects() { if (state.connected && await loadProjects()) await loadThreads(); }
async function expandProject(project, load = true) {
  if (project.needsFolder) return chooseSharedProjectFolder(project);
  if (!state.connected || state.sending || state.commandBusy || state.loading || !projects.data.some(entry => entry.id === project.id) || !project.roots[0]?.path) return;
  projects.expanded.add(project.id); projects.collapsed.delete(project.id);
  renderThreads();
  if (load) await loadThreads();
}
async function restoreStartupProject() {
  const project = projects.data.find(entry => entry.id === preferences.startupProjects[accessKey()]);
  if (project?.roots[0]?.path) {
    projects.selected = project.id; $('workspace').value = project.roots[0].path;
    await expandProject(project, false);
  }
}
const normalizedFolder = value => value.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
function projectAtPath(path, provider = selectedProvider()) {
  return projects.data.find(project => identityProvider(project.id) === provider && project.roots.some(root => normalizedFolder(root.path) === normalizedFolder(path)));
}
function startProject(project) {
  if (project.needsFolder) { chooseSharedProjectFolder(project).catch(showError); return; }
  if (!state.connected || state.sending || state.commandBusy || !project.roots[0]?.path) return;
  projects.selected = project.id;
  $('workspace').value = project.roots[0].path;
  projects.collapsed.delete(project.id);
  resetThread(undefined, identityProvider(project.id));
}
function interactionStatus(threadId) {
  if (!state.connected || !threadId) return null;
  const request = [...state.requests.values()].find(request => !request.params.threadId || request.params.threadId === threadId);
  return request ? ['item/tool/requestUserInput', 'mcpServer/elicitation/request'].includes(request.method) ? 'Waiting for your answer' : 'Waiting for your approval' : null;
}
function refreshDraftIndicators(refresh = false) {
  if (!api.draftIndicators) return;
  const machine = accessKey();
  if (drafts.indicators?.machine === machine) {
    drafts.indicators.again = true;
    drafts.indicators.refresh ||= refresh;
    return;
  }
  const visible = new Set([...$('threads').querySelectorAll('.thread')].map(button => button.dataset.threadId));
  if (refresh) {
    const current = new Set([...visible].map(id => machine + ':' + id));
    for (const key of drafts.pending.keys()) if (!current.has(key)) drafts.pending.delete(key);
  }
  const ids = [...visible].filter(id => refresh || !drafts.pending.has(machine + ':' + id));
  if (!ids.length) return;
  const request = { machine, localChanges: new Set(), again: false, refresh: false };
  drafts.indicators = request;
  api.draftIndicators(machine, ids).then(pending => {
    if (drafts.indicators !== request || machine !== accessKey() || request.refresh) return;
    const present = new Set(pending), changed = new Set();
    for (const id of ids) {
      if (request.localChanges.has(id)) continue;
      const key = machine + ':' + id, value = present.has(id);
      if (Boolean(drafts.pending.get(key)) !== value) changed.add(id);
      drafts.pending.set(key, value);
    }
    if (changed.size) renderThreadIndicators(changed);
  }).catch(error => {
    if (drafts.indicators === request && machine === accessKey()) showError(`Could not check unsent drafts: ${error.message}`);
  }).finally(() => {
    if (drafts.indicators !== request) return;
    drafts.indicators = null;
    if (request.again && machine === accessKey()) refreshDraftIndicators(request.refresh);
  });
}
const recentCompletions = new Map();
function forgetCompletionPulse(key) {
  const pending = recentCompletions.get(key);
  if (!pending) return;
  if (pending.dot) completionObserver.unobserve(pending.dot);
  clearTimeout(pending.timer);
  recentCompletions.delete(key);
}
function rememberCompletionPulse(key, completedAtMs) {
  const now = Date.now();
  const expires = (Number.isFinite(completedAtMs) ? Math.min(now, completedAtMs) : now) + 5 * 60 * 1000;
  if (expires <= now) return;
  recentCompletions.set(key, { expires, timer: setTimeout(() => forgetCompletionPulse(key), expires - now) });
}
const completionObserver = new IntersectionObserver(entries => {
  for (const { target, intersectionRatio } of entries) {
    if (document.hidden || intersectionRatio < 0.5 || !target.isConnected || !target.classList.contains('completed')) continue;
    const key = queueKey(target.parentElement.dataset.threadId);
    const pending = recentCompletions.get(key);
    if (pending?.dot !== target) continue;
    forgetCompletionPulse(key);
    if (pending.expires <= Date.now() || matchMedia('(prefers-reduced-motion: reduce)').matches) continue;
    target.animate([{ boxShadow: '0 0 0 0 #55a97700' }, { boxShadow: '0 0 0 4px #55a97755' }],
      { duration: 1250, iterations: 4, direction: 'alternate', easing: 'steps(12, end)' });
  }
}, { threshold: 0.5 });
document.addEventListener('visibilitychange', () => {
  completionObserver.disconnect();
  if (document.hidden) return;
  for (const { dot } of recentCompletions.values()) {
    if (dot?.isConnected && dot.classList.contains('completed')) completionObserver.observe(dot);
  }
});
function renderThreadIndicators(threadId = null) {
  renderFinishedButton();
  if (threadId === null) {
    if (threadDrag.source) { threadDrag.indicatorsPending = true; return; }
    threadDrag.indicatorsPending = false;
  }
  const finished = new Set(preferences.finishedThreads?.[accessKey()] || []);
  const single = typeof threadId === 'string';
  const threads = single ? null : new Map([...state.threads, ...state.pinnedThreads.values()].map(thread => [thread.id, thread]));
  const selector = single ? `.thread[data-thread-id="${CSS.escape(threadId)}"]` : '.thread';
  for (const button of $('threads').querySelectorAll(selector)) {
    const id = button.dataset.threadId;
    if (threadId instanceof Set && !threadId.has(id)) continue;
    const thread = single ? state.pinnedThreads.get(id) ?? state.threads.find(thread => thread.id === id) : threads.get(id);
    const key = queueKey(id);
    const waiting = interactionStatus(id);
    const compact = state.connected && compacting.has(id);
    const working = !waiting && state.connected && (compact || state.active.has(id) || state.dispatching.has(key) || thread?.status?.type === 'active');
    const completion = state.completions.get(key);
    const interrupted = completion === 'interrupted';
    const unread = state.unread.has(key);
    const visibleDraft = state.thread?.id === id && drafts.target?.threadId === id && drafts.target.machine === accessKey() && !drafts.suspended && !state.loading;
    const pending = visibleDraft ? Boolean($('prompt').value.trim() || state.images.length) : drafts.pending.get(key);
    button.classList.toggle('unread', unread);
    button.classList.toggle('is-finished', finished.has(id));
    const label = waiting || (compact ? 'Compacting context…' : working ? 'Working…' : interrupted ? 'Interrupted' : pending ? 'Unsent prompt' : unread ? 'Unread' : completion === 'completed' ? 'Finished' : completion === 'failed' ? 'Failed' : '');
    const scheduled = scheduledFor(id);
    let clock = button.querySelector('.thread-schedule');
    const scheduledLabel = scheduled.length ? `${scheduled.length} scheduled message(s); next ${new Date(scheduled[0].runAt).toLocaleString()}` : '';
    if (!scheduled.length) clock?.remove();
    else {
      if (!clock) {
        clock = document.createElement('span'); clock.className = 'thread-schedule'; clock.setAttribute('role', 'img');
        clock.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
        button.append(clock);
      }
      if (clock.title !== scheduledLabel) { clock.title = scheduledLabel; clock.setAttribute('aria-label', scheduledLabel); }
    }
    const description = [finished.has(id) ? 'Marked finished' : '', label, pending && (waiting || working || interrupted) ? 'Unsent prompt' : '', (pending || interrupted) && unread ? 'Unread' : '', scheduledLabel].filter(Boolean).join(' · ');
    const title = button.querySelector('strong').textContent + (description ? ' · ' + description : '');
    if (button.title !== title) {
      button.title = title;
      if (description) button.setAttribute('aria-label', title); else button.removeAttribute('aria-label');
    }
    let indicator = button.querySelector('.thread-state');
    if (!label) { indicator?.remove(); continue; }
    if (!indicator) {
      indicator = document.createElement('span'); indicator.setAttribute('role', 'img');
      button.prepend(indicator);
    }
    const indicatorClass = 'thread-state ' + (waiting ? 'waiting' : working ? 'working' : interrupted ? 'failed' : pending ? 'draft' : unread ? 'unread' : completion);
    if (indicator.className !== indicatorClass) {
      if (indicator.classList.contains('completed')) {
        completionObserver.unobserve(indicator);
        for (const animation of indicator.getAnimations()) animation.cancel();
      }
      indicator.className = indicatorClass;
    }
    const pulse = completion === 'completed' && recentCompletions.get(key);
    if (pulse && indicator.classList.contains('completed')) {
      if (pulse.dot && pulse.dot !== indicator) completionObserver.unobserve(pulse.dot);
      pulse.dot = indicator;
      if (!document.hidden) completionObserver.observe(indicator);
    }
    if (indicator.title !== label) { indicator.title = label; indicator.setAttribute('aria-label', label); }
  }
}
function renderFinishedButton() {
  const button = $('mark-finished');
  const finished = Boolean(state.thread && preferences.finishedThreads?.[accessKey()]?.includes(state.thread.id));
  button.hidden = !state.thread;
  button.disabled = Boolean(state.finishing);
  button.textContent = finished ? '✓ Finished' : 'Mark finished';
  button.title = finished ? 'Mark unfinished' : 'Mark conversation finished';
  button.setAttribute('aria-pressed', String(finished));
}
$('mark-finished').onclick = async () => {
  if (!state.thread || state.finishing) return;
  const machine = accessKey(), threadId = state.thread.id;
  const finished = !preferences.finishedThreads?.[machine]?.includes(threadId);
  state.finishing = true; renderFinishedButton();
  try { await savePreferences({ finishedThread: { machine, threadId, finished } }); }
  catch (error) { showError(`Could not save finished conversation: ${error.message}`); }
  finally { state.finishing = false; renderThreadIndicators(); }
};
function restoreUnread() {
  const machine = accessKey();
  const prefix = accessKey() + ':';
  try {
    let saved = preferences.conversationStates[machine];
    if (!saved) {
      const legacy = JSON.parse(localStorage.getItem(machine + ':unread') || '[]');
      saved = { unread: Array.isArray(legacy) ? legacy.filter(id => typeof id === 'string' && id) : [], completions: {} };
      saveConversationMarkers({ machine, ...saved });
    }
    for (const key of state.unread) if (key.startsWith(prefix)) state.unread.delete(key);
    for (const key of state.completions.keys()) if (key.startsWith(prefix)) state.completions.delete(key);
    for (const id of saved.unread) state.unread.add(prefix + id);
    for (const [id, status] of Object.entries(saved.completions)) state.completions.set(prefix + id, status);
  } catch (error) { showError(`Could not load unread markers: ${error.message}`); }
}
function saveConversationMarkers(value, change) {
  api.saveConversationState(value, change);
  preferences.conversationStates[value.machine] = { unread: [...value.unread], completions: { ...value.completions } };
}
function conversationMarkers(unread = state.unread, completions = state.completions) {
  const machine = accessKey(); const prefix = machine + ':';
  return { machine, unread: [...unread].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)), completions: Object.fromEntries([...completions].filter(([key]) => key.startsWith(prefix)).map(([key, status]) => [key.slice(prefix.length), status])) };
}
function setUnread(threadId, unread) {
  const key = queueKey(threadId);
  if (state.unread.has(key) === unread) return true;
  const next = new Set(state.unread);
  if (unread) next.add(key); else next.delete(key);
  try {
    saveConversationMarkers(conversationMarkers(next), { threadId, field: 'unread', value: unread });
    state.unread = next; renderThreadIndicators(threadId); return true;
  } catch (error) { showError(`Could not save unread markers: ${error.message}`); return false; }
}
function setCompletion(threadId, status = null, completedAtMs) {
  const key = queueKey(threadId);
  forgetCompletionPulse(key);
  if (status === 'completed') rememberCompletionPulse(key, completedAtMs);
  if ((state.completions.get(key) || null) === status) return true;
  const next = new Map(state.completions);
  if (status) next.set(key, status); else next.delete(key);
  try {
    const seenTurnIds = !status && state.thread?.id === threadId ? [...new Set([...state.items.values()].map(record => record.turnId).filter(Boolean))].slice(-1000) : [];
    saveConversationMarkers(conversationMarkers(state.unread, next), { threadId, field: 'completion', value: status, turnId: observedTurns.get(queueKey(threadId)), seenTurnIds });
    state.completions = next; return true;
  } catch (error) { showError(`Could not save conversation markers: ${error.message}`); return false; }
}
function isManuallyUnread(threadId) {
  return Boolean(threadId && state.manualUnread?.key === queueKey(threadId) && state.manualUnread.selection === state.selection && state.unread.has(queueKey(threadId)));
}
function isViewingLatest(threadId) {
  const timeline = $('timeline');
  return Boolean(threadId && state.thread?.id === threadId && !isManuallyUnread(threadId) && !state.loading && machineView?.current() !== false && !document.hidden && document.hasFocus() && !document.querySelector('dialog[open]') && timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 24);
}
function acknowledgeVisibleThread(event) {
  if (machineView?.current() === false) return;
  if (isManuallyUnread(state.thread?.id)) {
    if (state.loading || document.hidden || !document.hasFocus() || document.querySelector('dialog[open]') || ['scroll', 'close'].includes(event?.type)) return;
    state.manualUnread = null;
  }
  if (!isViewingLatest(state.thread?.id)) return;
  const key = queueKey(state.thread.id);
  const completed = state.completions.has(key);
  if (completed) setCompletion(state.thread.id);
  if (state.unread.has(key)) setUnread(state.thread.id, false);
  else if (completed) renderThreadIndicators(state.thread.id);
}
function markUnread(thread) {
  if (!thread?.id) return;
  if (setUnread(thread.id, true) && state.thread?.id === thread.id) state.manualUnread = { key: queueKey(thread.id), selection: state.selection };
  $('thread-menu').hidden = true;
}
function unreadShortcut(event) {
  const modified = (event.metaKey || event.ctrlKey) && event.shiftKey;
  const focused = event.target?.ownerDocument?.activeElement ?? document.activeElement;
  const focusedThread = focused?.closest('#threads .thread');
  const inTimeline = $('timeline').contains(focused);
  const typing = event.target?.closest?.('input,textarea,select,[contenteditable]');
  const plain = !event.metaKey && !event.ctrlKey && !typing && (inTimeline || focusedThread?.dataset.threadId === state.thread?.id);
  if (!(modified || plain) || event.altKey || event.isComposing || event.key?.toLowerCase() !== 'u' || document.querySelector('dialog[open]') || !state.thread) return;
  event.preventDefault(); markUnread(state.thread);
}
function conversationArrow(event) {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !['ArrowUp', 'ArrowDown'].includes(event.key) || document.querySelector('dialog[open]')) return;
  const focused = event.target.closest?.('.thread');
  if (!focused || !state.connected || state.connecting || state.commandBusy) return;
  const rows = [...$('threads').querySelectorAll('.thread')].filter(button => !button.disabled && button.checkVisibility());
  const index = rows.indexOf(focused);
  if (index < 0) return;
  event.preventDefault();
  const next = rows[index + (event.key === 'ArrowDown' ? 1 : -1)];
  if (!next) return;
  next.scrollIntoView({ block: 'nearest' });
  next.click();
}
function setThreadRuntimeStatus(threadId, status) {
  for (const thread of [...state.threads, ...state.pinnedThreads.values(), ...(state.thread ? [state.thread] : [])]) if (thread.id === threadId) thread.status = status;
}
const activeChecks = new Map();
const isTerminalTurn = turn => turn.statusKnown !== false && ['completed', 'failed', 'interrupted'].includes(turn.status);
function settleActiveCheck(threadId) {
  const check = activeChecks.get(threadId);
  activeChecks.delete(threadId);
  check?.complete();
}
async function readLatestTurn(threadId, turnId, current, withReply = false, expected) {
  const params = { threadId, limit: 1, sortDirection: 'desc', itemsView: withReply ? 'full' : 'notLoaded' };
  let history = await rpc('thread/turns/list', params);
  let latest = history.data[0], reply, sourceCommandId, hasPrompt = false, epoch = expected?.historyEpoch;
  const seen = new Set();
  while (current() && latest?.id === turnId) {
    if (withReply) {
      const pageEpoch = pageHistoryEpoch(history);
      if (historyReset(null, pageEpoch, epoch)) return {};
      epoch ||= pageEpoch;
      sourceCommandId = latest.sourceCommandId || sourceCommandId;
      if (expected?.requirePrompt) hasPrompt ||= latest.items?.some(item => item.type === 'userMessage' && matchesTurnCommand(expected, item));
      else reply ||= workflowReply(latest);
    }
    const cursor = history.nextCursor;
    if (latest.statusKnown !== false || !cursor) break;
    if (seen.has(cursor)) throw new Error('The agent repeated a history cursor while checking the active turn.');
    seen.add(cursor);
    if (reply || hasPrompt) params.itemsView = 'notLoaded';
    history = await rpc('thread/turns/list', { ...params, cursor });
    const matching = history.data.find(turn => turn.id === turnId);
    if (!matching) break;
    latest = withReply ? matching : { ...matching, items: undefined };
  }
  if (expected && (!matchesTurnCommand(expected, { sourceCommandId }) || expected.requirePrompt && !hasPrompt)) return {};
  return { latest, reply };
}
async function reconcileActiveTurn(threadId, retry) {
  const turnId = state.active.get(threadId), options = state.options;
  if (!turnId || !state.connected || !state.owned.has(threadId) || !supports('thread/turns/list', identityProvider(threadId))) return;
  const previous = activeChecks.get(threadId);
  if (previous?.turnId === turnId && previous.options === options) { if (retry) previous.retry = retry; return previous.promise; }
  const check = { options, turnId, retry };
  activeChecks.set(threadId, check);
  const current = () => state.connected && state.options === options && activeChecks.get(threadId) === check && state.active.get(threadId) === turnId;
  const completed = new Promise(resolve => { check.complete = resolve; });
  const historyCheck = (async () => {
    let latest;
    do {
      check.refresh = false;
      const pending = unconfirmedDrafts.has(pendingDraftKey(threadId, turnId));
      ({ latest } = await readLatestTurn(threadId, turnId, () => current() && !check.refresh, pending));
      if (!current()) return;
    } while (check.refresh);
    const terminal = latest?.id === turnId && isTerminalTurn(latest);
    if (state.loading && state.thread?.id === threadId) {
      const key = queueKey(threadId), send = composerSends.get(key);
      const stopping = send?.stop && send.edit.latestTurnId === turnId;
      if (!terminal || !stopping && state.queues.get(key)?.steering?.turnId !== turnId && workflows.get(threadId)?.turnId !== turnId) return;
    }
    if (terminal) handleNotification({ method: 'turn/completed', params: { threadId, turn: latest } }, check.retry);
    else if (latest?.status === 'inProgress') { setActiveTurn(threadId, latest); setThreadRuntimeStatus(threadId, { type: 'active' }); updateBusy(); renderQueue(); }
  })();
  check.promise = Promise.race([historyCheck, completed]).finally(() => { if (activeChecks.get(threadId) === check) activeChecks.delete(threadId); });
  return check.promise;
}
function finishCompaction(threadId, turnId) {
  if (!turnId || compacting.get(threadId)?.turnId === turnId) compacting.delete(threadId);
}

async function togglePin(thread) {
  if (!state.connected || state.pinning.has(thread.id) || state.archiving?.threadId === thread.id) return;
  const options = state.options;
  state.pinning.add(thread.id);
  renderThreads();
  try {
    const pinned = activeHandoff(thread.id)?.parts.find(part => state.pinnedIds.has(part.id))?.id || thread.id;
    const ids = await api.setPin(pinned, !state.pinnedIds.has(pinned));
    if (state.options !== options) return;
    state.pinnedIds = new Set(ids);
    if (state.pinnedIds.has(thread.id)) state.pinnedThreads.set(thread.id, thread);
    else state.pinnedThreads.delete(pinned);
    updateSidebarSnapshot(snapshot => {
      const pinned = new Map(snapshot.pinned.filter(row => state.pinnedIds.has(row.id)).map(row => [row.id, row]));
      if (state.pinnedIds.has(thread.id)) pinned.set(thread.id, sidebarThread(thread));
      snapshot.pinned = ids.map(id => pinned.get(id)).filter(Boolean).slice(0, 100);
    });
  } finally {
    if (state.options === options) { state.pinning.delete(thread.id); renderThreads(); }
  }
}
let searchTimer, pendingThreadSearch, pendingThreadList, completedProjectRefresh;
let searchCatalog = [];
const pendingThreadReads = new Map();
function resetThreadListRequests(renderOffline = false) {
  state.listGeneration++;
  clearTimeout(completedProjectRefresh?.timer); completedProjectRefresh = null;
  clearTimeout(searchTimer);
  pendingThreadSearch = null;
  pendingThreadList = null;
  searchCatalog = [];
  pendingThreadReads.clear();
  $('search-progress').hidden = true;
  if (renderOffline && ($('search').value.trim() || state.threadSearch)) renderThreads();
}
function threadListQuery(searchTerm) { return JSON.stringify([accessKey(), searchTerm, projects.data.map(project => project.id).sort()]); }
function refreshCompletedProject(threadId) {
  const thread = state.thread?.id === threadId ? state.thread : state.threads.find(entry => entry.id === threadId) || state.pinnedThreads.get(threadId);
  const projectId = projects.data.some(project => project.id === thread?.projectId) ? thread.projectId : null;
  refreshProjectGroups([projectId]);
}
function refreshProjectGroups(projectIds) {
  if (!state.connected || $('search').value.trim()) return false;
  const query = threadListQuery(null);
  if (state.threadQuery !== query && pendingThreadList?.query !== query) return false;
  const generation = state.listGeneration, options = state.options;
  let request = completedProjectRefresh;
  if (!request || request.generation !== generation || request.options !== options || request.query !== query) {
    clearTimeout(request?.timer);
    request = completedProjectRefresh = { generation, options, query, groups: new Set() };
    const current = () => state.connected && state.options === options && state.listGeneration === generation && state.threadQuery === query && threadListQuery(null) === query && !$('search').value.trim();
    const refresh = async () => {
      if (pendingThreadList?.generation === generation && pendingThreadList.query === query) await pendingThreadList.promise.catch(() => {});
      const groups = [...request.groups]; request.groups.clear();
      const threads = state.threads;
      try {
        if (current()) {
          const applied = await loadThreadPage({ more: false, query, searchTerm: null, current: () => current() && state.threads === threads, refreshGroups: groups });
          if (!applied && current() && state.threads !== threads) for (const group of groups) request.groups.add(group);
        }
      } catch (error) {
        if (current()) trace('threads.completion-refresh.failed', { error: error.message });
      } finally {
        if (completedProjectRefresh === request) {
          if (request.groups.size && current()) request.timer = setTimeout(refresh, 150);
          else completedProjectRefresh = null;
        }
      }
    };
    request.timer = setTimeout(refresh, 150);
  }
  for (const projectId of projectIds) request.groups.add(projectId);
  return true;
}
async function loadThreads(more = false, projectId = null) {
  if (!state.connected) return;
  if (!more) clearTimeout(searchTimer);
  const searchTerm = $('search').value.trim() || null;
  const query = threadListQuery(searchTerm);
  if (!more && searchTerm && pendingThreadSearch?.query === query && pendingThreadSearch.generation === state.listGeneration) return pendingThreadSearch.promise;
  const generation = more ? state.listGeneration : ++state.listGeneration;
  const request = { query, generation, needsRefresh: false, term: searchTerm?.toLowerCase(), titles: new Map() };
  const current = () => state.connected && generation === state.listGeneration && ($('search').value.trim() || null) === searchTerm;
  const usable = () => current() && !request.needsRefresh;
  if (!more && searchTerm) {
    if (!state.threadSearch) searchCatalog = state.threads;
    pendingThreadSearch = request;
  } else if (!more) pendingThreadList = request;
  request.promise = loadThreadPage({ more, projectId, query, searchTerm, current: usable, searchRequest: !more && searchTerm ? request : null }).catch(error => {
    if (!usable()) return;
    if (more && (error.code === 'CONVERSATION_LIST_EXPIRED' || /conversation list expired\. Refresh the list\./i.test(error.message))) {
      return loadThreadPage({ more: false, query, searchTerm, current: usable, refreshGroups: [searchTerm ? null : projectId], extend: true });
    }
    if (!more && request.titles.size) {
      const ids = state.threadSearch?.term === request.term ? state.threadSearch.ids : new Set();
      state.threadSearch = { term: request.term, ids, titles: request.titles };
    }
    if (!more && !searchTerm && !$('search-progress').hidden) {
      $('threads').replaceChildren();
      $('more-threads').hidden = true;
    }
    throw error;
  }).finally(() => {
    if (pendingThreadSearch === request) pendingThreadSearch = null;
    if (pendingThreadList === request) pendingThreadList = null;
    if (more || !current()) return;
    if (request.needsRefresh) return loadThreads();
    $('search-progress').hidden = true;
    $('more-threads').hidden = state.threadQuery !== query || !state.threadCursor;
    if (searchTerm && !$('threads').querySelector('.thread')) renderThreads();
  });
  return request.promise;
}
async function loadMoreConversations(button, projectId = null) {
  if (button.disabled) return;
  const label = button.textContent;
  button.disabled = true; button.textContent = 'Loading conversations…';
  try { await loadThreads(true, projectId); }
  catch (error) { showError(error); }
  finally { button.disabled = false; button.textContent = label; }
}
function mergeListedThread(previous, thread, promotion = false) {
  if (!previous || thread.needsFolder || (previous.projectId || null) !== (thread.projectId || null) || threadProvider(previous) !== threadProvider(thread)) return thread;
  if (thread.catalogOnly && !previous.catalogOnly && !previous.remoteOnly) {
    return (thread.updatedAt || 0) >= (previous.updatedAt || 0)
      ? { ...previous, name: thread.name, preview: thread.preview, updatedAt: thread.updatedAt }
      : previous;
  }
  if (!thread.catalogOnly && (promotion || previous.catalogOnly) && (previous.updatedAt || 0) > (thread.updatedAt || 0)) {
    return { ...thread, name: previous.name, preview: previous.preview, updatedAt: previous.updatedAt };
  }
  return thread;
}
async function loadThreadPage({ more, projectId, query, searchTerm, current, refreshGroups, searchRequest, extend = false }) {
  const sameQuery = state.threadQuery === query;
  if ((more || refreshGroups) && !sameQuery) return;
  const filters = refreshGroups || (searchTerm ? [null] : more ? [projectId] : [null, ...projects.data.map(project => project.id)]);
  const filterByProject = !searchTerm && projects.data.length > 0;
  const listRefresh = !more && filterByProject && filters.length > 1 ? { listRefresh: crypto.randomUUID() } : undefined;
  const results = await Promise.allSettled(filters.map(async id => {
    const compact = id && !projects.expanded.has(id);
    const fullPageSize = id ? 30 : 50;
    const limit = compact ? 5 : fullPageSize;
    const loaded = state.threadCoverage?.get(id) || 0;
    const target = !more && sameQuery && !compact ? Math.max(1, loaded + (extend ? limit : 0)) : 1;
    const data = [], updates = [], errors = [], providers = new Set();
    const seenCursors = new Set();
    let cursor = more ? (id ? projects.cursors.get(id) : state.threadCursor) : null;
    let loadedPage = false;
    do {
      if (seenCursors.has(cursor)) throw new Error('The agent repeated a list cursor. Refresh the conversations.');
      seenCursors.add(cursor);
      const pageLimit = refreshGroups && !extend ? Math.min(300, Math.max(limit, target - data.length)) : limit;
      const params = { limit: pageLimit, sortKey: 'updated_at', modelProviders: [], searchTerm, cursor, ...(filterByProject ? { projectId: id } : {}) };
      const page = await (searchRequest ? api.rpc('thread/list', params, { searchPreview: searchRequest.generation }) : rpc('thread/list', params, false, undefined, listRefresh));
      data.push(...page.data); updates.push(...page.updates || []); errors.push(...page.errors || []);
      for (const provider of page.providers ?? page.data.map(threadProvider)) providers.add(provider);
      if (page.failed) break;
      loadedPage = true;
      cursor = page.nextCursor;
      if (cursor && !page.data.length && current()) await new Promise(resolve => setTimeout(resolve, 16));
    } while (cursor && data.length < target && current());
    return { data, updates, nextCursor: cursor, errors, providers, loadedPage };
  }));
  if (!current()) return;
  if (results.every(result => result.status === 'rejected')) throw results[0].reason;
  const pages = results.map((result, index) => result.status === 'fulfilled' ? result.value : {
    data: [], updates: [], nextCursor: null, loadedPage: false,
    errors: [{ provider: filters[index] ? identityProvider(filters[index]) : null, message: result.reason.message }]
  });
  filters.forEach((id, index) => {
    const { errors, providers } = pages[index];
    const kind = searchTerm ? 'thread/search' : id ? `thread/list:${id}` : 'thread/list';
    reportProviderErrors(errors, kind, providers);
  });
  const refreshedGroups = new Set(sameQuery ? filters.filter((_, index) => pages[index].loadedPage) : filters);
  if (!refreshedGroups.size) return true;
  const covered = thread => refreshedGroups.has(filterByProject ? thread.projectId || null : null);
  const failed = new Set(pages.flatMap((page, index) => refreshedGroups.has(filters[index]) ? page.errors.map(error => error.provider) : []));
  const listed = new Set(pages.flatMap(page => page.data.map(thread => thread.id)));
  if (!more && sameQuery) for (const thread of state.threads) if (covered(thread) && failed.has(threadProvider(thread)) && !listed.has(thread.id)) { pages[0].data.push(thread); listed.add(thread.id); }
  const machine = accessKey();
  for (const [index, id] of filters.entries()) {
    const ids = preferences.threadOrders[machine]?.[id];
    if (!id || !ids?.length || preferences.threadOrderCutoffs[machine]?.[id] !== undefined) continue;
    const known = new Set(ids);
    const dates = pages[index].data.filter(thread => known.has(thread.id) && Number.isSafeInteger(thread.createdAt) && thread.createdAt >= 0).map(thread => thread.createdAt);
    if (!dates.length) continue;
    const saved = await api.savePreferences({ threadOrder: { machine, projectId: id, cutoff: Math.max(...dates) } });
    if (!current()) return;
    preferences.threadOrderCutoffs[machine] = { ...saved.threadOrderCutoffs[machine], ...preferences.threadOrderCutoffs[machine] };
  }
  const combined = [...(more ? state.threads : state.threads.filter(thread => !covered(thread))), ...pages.flatMap(page => page.data)];
  if (!searchTerm) {
    const listed = new Set(combined.map(thread => thread.id));
    const archived = new Set(preferences.archivedThreads?.[machine]);
    for (const [index, thread] of [...state.threads, ...(state.thread ? [state.thread] : [])].entries()) {
      if (listed.has(thread.id) || archived.has(thread.id) || !covered(thread) || thread.id !== state.thread?.id && (!sameQuery || !state.active.has(thread.id))) continue;
      combined.splice(Math.min(index, combined.length), 0, thread); listed.add(thread.id);
      trace('threads.refresh-retained', { threadId: thread.id, reason: 'open-or-running-chat-missing-from-page' });
    }
  }
  const previousRows = new Map([...state.pinnedThreads.values(), ...state.threads, ...(state.thread ? [state.thread] : [])].map(thread => [thread.id, thread]));
  const rows = new Map();
  for (const thread of combined) rows.set(thread.id, mergeListedThread(rows.get(thread.id) || previousRows.get(thread.id), thread));
  for (const page of pages) for (const thread of page.updates) if (rows.has(thread.id)) { rows.set(thread.id, mergeListedThread(rows.get(thread.id), thread, true)); listed.add(thread.id); }
  state.threads = [...rows.values()];
  state.threadSearch = searchTerm ? { term: searchTerm.toLowerCase(), ids: new Set(state.threads.map(thread => thread.id)), titles: searchRequest?.titles || state.threadSearch?.titles } : null;
  if (!searchTerm) searchCatalog = [];
  const refreshedAllGroups = refreshedGroups.size === filters.length;
  if (refreshedAllGroups && !refreshGroups && (!more || !sameQuery)) state.threadCoverage = new Map();
  filters.forEach((id, index) => {
    if (refreshedGroups.has(id)) state.threadCoverage.set(id, (more ? state.threadCoverage.get(id) || 0 : 0) + pages[index].data.length);
  });
  state.threadQuery = query;
  if (refreshedAllGroups && !more && !refreshGroups) projects.cursors.clear();
  filters.forEach((id, index) => {
    if (!refreshedGroups.has(id)) return;
    if (id) projects.cursors.set(id, pages[index].nextCursor);
    else state.threadCursor = pages[index].nextCursor;
  });
  for (const thread of state.threads) if (state.pinnedIds.has(thread.id)) state.pinnedThreads.set(thread.id, thread);
  if (!searchTerm) {
    if (filterByProject) promoteUnlistedPins();
    const preview = more ? state.sidebarPreview || readSidebarSnapshot() : retainSidebarPreview(filters, pages, results, !refreshGroups);
    saveSidebar(preview, listed);
  }
  if (!refreshGroups) {
    loadMissingPins(current, () => {
      if (filterByProject) promoteUnlistedPins();
      renderThreads();
    }).catch(error => { if (current()) showError(error); });
  }
  renderThreads();
  updateSettingsActions();
  return true;
}
function promoteUnlistedPins() {
  if (!state.pinnedThreads.size) return;
  const projectIds = new Set(projects.data.map(project => project.id));
  const threadIds = new Set(state.threads.map(thread => thread.id));
  const unlisted = [...state.pinnedThreads.values()].filter(thread => thread.projectId && !projectIds.has(thread.projectId) && !threadIds.has(thread.id));
  if (unlisted.length) state.threads = [...state.threads, ...unlisted];
}
const pinRedrawDelay = 32, pinCacheSaveDelay = 150;
let pinCacheSave;
function schedulePinCacheSave() {
  clearTimeout(pinCacheSave?.timer);
  pinCacheSave = { machine: accessKey(), timer: setTimeout(flushPinCacheSave, pinCacheSaveDelay) };
}
function flushPinCacheSave() {
  if (!pinCacheSave) return;
  const { machine, timer } = pinCacheSave;
  clearTimeout(timer);
  pinCacheSave = null;
  if (machine !== accessKey()) return;
  if (!state.threadSearch && state.threadQuery === threadListQuery(null)) {
    saveSidebar(state.sidebarPreview, new Set(state.threads.map(thread => thread.id)));
  } else {
    // Search results must not replace the cached conversation list.
    try {
      const snapshot = readSidebarSnapshot() || { threads: [], pinned: [], projects: [] };
      const pinned = sidebarPins(snapshot);
      const resolved = new Map(pinned.filter(pin => state.pinnedThreads.has(pin.id)).map(pin => [pin.id, pin]));
      const threads = snapshot.threads.map(thread => resolved.get(thread.id) ?? thread);
      writeSidebarSnapshot({ ...snapshot, threads, pinned });
    } catch (error) { trace('threads.cache.failed', { error: error.message }); }
  }
}
function loadMissingPins(current, onUpdate) {
  const missing = [...state.pinnedIds].filter(id => !state.pinnedThreads.has(id));
  state.failedPins.clear();
  let redraw = null;
  const flush = () => {
    if (redraw === null) return;
    clearTimeout(redraw); redraw = null;
    if (current()) onUpdate();
  };
  const update = (id, thread) => {
    if (!current() || !state.pinnedIds.has(id) || state.pinnedThreads.has(id)) return;
    if (thread?.id === id) {
      state.failedPins.delete(id);
      state.pinnedThreads.set(id, thread);
      if (state.sidebarPreview) removeSidebarSnapshotRows(state.sidebarPreview, new Set([id]));
      schedulePinCacheSave();
    } else state.failedPins.add(id);
    redraw ??= setTimeout(flush, pinRedrawDelay);
  };
  return Promise.all(missing.map(id => readThreadMetadata(id).then(result => update(id, result?.thread), () => update(id)))).then(flush);
}
function readThreadMetadata(threadId) {
  const pending = pendingThreadReads.get(threadId);
  if (pending) return pending;
  const request = rpc('thread/read', { threadId, includeTurns: false }).finally(() => {
    if (pendingThreadReads.get(threadId) === request) pendingThreadReads.delete(threadId);
  });
  pendingThreadReads.set(threadId, request);
  return request;
}
function savedNewChatModels(machine = accessKey()) {
  const key = machine + ':new-chat-model';
  try {
    const models = JSON.parse(localStorage.getItem(key + 's') || '[]');
    const providers = new Set(['codex', ...(state.options?.agents || agents.available).map(agent => agent.id)]);
    const legacy = [localStorage.getItem(key), ...[...providers].map(provider => localStorage.getItem(key + ':' + provider))];
    return [...new Set([...(Array.isArray(models) ? models : []), ...legacy].filter(model => typeof model === 'string'))];
  } catch (error) { trace('new-chat-model.restore.failed', { error: error.message }); }
  return [];
}
function rememberNewChatModel(machine, model) {
  const recent = savedNewChatModels(machine).filter(previous => identityProvider(previous) !== identityProvider(model));
  try { localStorage.setItem(machine + ':new-chat-models', JSON.stringify([model, ...recent])); }
  catch (error) { trace('new-chat-model.save.failed', { error: error.message }); }
}
async function loadNewChatHistory() {
  const options = state.options;
  const providers = new Set([...$('model').options].filter(option => !modelUnavailable(option.value, identityProvider(option.value))).map(option => identityProvider(option.value)));
  for (const model of savedNewChatModels()) if (!modelUnavailable(model, identityProvider(model))) providers.delete(identityProvider(model));
  await Promise.all([...providers].filter(provider => !newChatHistory.has(provider)).map(async provider => {
    try {
      const { data } = await api.rpc('thread/list', { provider, limit: 10, sortKey: 'created_at', sortDirection: 'desc', modelProviders: [] }, { provider, nativeOnly: true });
      if (state.options === options && state.connected) newChatHistory.set(provider, data.filter(thread => typeof thread.model === 'string' && Number.isFinite(thread.createdAt)));
    } catch (error) { trace('new-chat-model.history.failed', { provider, error: error.message }); }
  }));
  if (state.options === options) refreshAutomaticNewChatModel();
}
function newChatModel(projectProvider) {
  const available = model => (!projectProvider || identityProvider(model) === projectProvider) && !modelUnavailable(model, identityProvider(model));
  const saved = savedNewChatModels().find(available);
  if (saved !== undefined) return saved;
  let newest = null;
  for (const threads of newChatHistory.values()) for (const thread of threads) {
    if ((!newest || thread.createdAt > newest.createdAt) && available(thread.model)) newest = thread;
  }
  return newest?.model ?? [...$('model').options].find(option => available(option.value))?.value ?? defaultModelFor(projectProvider || 'codex');
}
function newChatProject(projectProvider, model) {
  const provider = identityProvider(model);
  if (!projectProvider && projects.selected && identityProvider(projects.selected) !== provider) {
    return projectAtPath($('workspace').value.trim(), provider)?.id ?? null;
  }
  return projects.selected;
}
function refreshAutomaticNewChatModel() {
  const automatic = automaticNewChatModel;
  if (!automatic || !state.connected || state.thread || state.sending || state.commandBusy || state.loading || state.folderSelecting || drafts.suspended || $('prompt').value || state.images.length || $('model').value !== automatic.model) return;
  const model = newChatModel(automatic.provider);
  if (model === automatic.model) return;
  const projectId = newChatProject(automatic.provider, model);
  const projectChanged = projectId !== projects.selected;
  if (projectChanged && drafts.target && api.saveDraft && !saveComposerDraft()) return;
  automatic.model = model;
  selectSavedModel(model); updateEfforts();
  if (projectChanged) {
    projects.selected = projectId;
    drafts.target = null;
    activateComposerDraft();
    if (automaticNewChatModel?.sendTime !== undefined) setSendTime(automaticNewChatModel.sendTime, automaticNewChatModel.repeatHours);
  }
  syncComposerAgent(); updateBusy();
}
function resetThread(folder, projectProvider) {
  flushStreamedItems();
  closeMessageEdit({ save: true });
  const previousLoadingThread = state.loading && !state.connecting ? state.thread?.id : null;
  rememberTimeline();
  state.historyView = null;
  state.offlineHistory = null;
  setUnfinished();
  setTimelineFollowing(true);
  pinnedMessages.jumping = null; state.olderHistory = null; $('older-turns').disabled = false;
  saveComposerDraft(); drafts.target = null;
  clearQueueDrag();
  imageLoads.clear(); historyImageObserver.disconnect(); $('image-preview-dialog').close();
  state.selection++;
  const project = projects.data.find(project => project.id === projects.selected);
  if (typeof folder === 'string') $('workspace').value = folder;
  else if (project?.roots[0]?.path) $('workspace').value = project.roots[0].path;
  modes.plan = false; hideSlash();
  state.images = [];
  renderImages();
  state.historyEvents = null;
  state.loading = false;
  state.historyLoadFailed = false;
  agents.handoff = null;
  state.thread = null;
  machineView?.visit();
  $('speed').value = 'default';
  setSendTime();
  state.items = new Map();
  state.turnCursor = null;
  $('messages').replaceChildren();
  $('welcome').hidden = false;
  $('older-turns').hidden = true;
  $('thread-title').textContent = 'New conversation';
  $('thread-path').textContent = $('workspace').value;
  renderConversationNote();
  $('prompt').value = '';
  automaticNewChatModel = { provider: projectProvider, model: newChatModel(projectProvider) };
  reasoning.draftEffort = null;
  selectSavedModel(automaticNewChatModel.model);
  updateEfforts();
  projects.selected = newChatProject(projectProvider, automaticNewChatModel.model);
  activateComposerDraft();
  syncComposerAgent();
  renderScopedError(true);
  renderThreads();
  renderRequests();
  updateBusy();
  $('prompt').focus();
  resumeQueueAfterNavigation(previousLoadingThread);
}
function updateThreadSelection(previous, thread) {
  const listed = state.threads.find(entry => entry.id === thread.id);
  if (listed && listed !== thread) Object.assign(listed, thread);
  const list = $('threads');
  const selectedRow = list.querySelector(`.thread[data-thread-id="${CSS.escape(thread.id)}"]`);
  const project = projects.data.find(entry => entry.id === (listed || thread).projectId);
  const moved = selectedRow && selectedRow.closest('.project-group')?.dataset.projectId !== project?.id;
  if (moved || !list.firstElementChild || !selectedRow && listed && !$('search').value.trim()) { renderThreads(); return; }
  for (const id of new Set([previous?.id, thread.id])) {
    if (!id) continue;
    const selected = id === thread.id;
    for (const button of list.querySelectorAll(`.thread[data-thread-id="${CSS.escape(id)}"]`)) {
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-current', String(selected));
      if (selected) {
        const title = displayedTitle(thread);
        button.title = title; button.querySelector('strong').textContent = title;
        const pin = button.nextElementSibling;
        if (pin?.classList.contains('pin-thread')) pin.setAttribute('aria-label', `${pin.title}: ${title}`);
      }
    }
    if (!selected) renderThreadIndicators(id);
  }
}
function setThread(thread, reuseSidebar = false) {
  const previous = state.thread;
  if (previous?.id !== thread.id) $('speed').value = 'default';
  if (previous?.id !== thread.id) { saveComposerDraft(); drafts.target = null; modes.plan = modes.threads.get(thread.id) || false; setSendTime(); }
  if (previous?.id !== thread.id) agents.handoff = null;
  state.thread = thread;
  machineView?.visit();
  projects.selected = thread.projectId || null;
  if (state.pinnedIds.has(thread.id)) state.pinnedThreads.set(thread.id, thread);
  $('thread-title').textContent = displayedTitle(thread);
  $('thread-path').textContent = thread.cwd;
  renderConversationNote();
  $('welcome').hidden = true;
  const keepDraftSettings = api.draft && drafts.target && ($('prompt').value || state.images.length);
  if (!keepDraftSettings) {
    if (thread.model && [...$('model').options].some(option => option.value === thread.model)) $('model').value = thread.model;
  }
  syncComposerAgent();
  renderScopedError(previous?.id !== thread.id);
  if (!keepDraftSettings) updateEfforts({ preferred: thread.reasoningEffort });
  activateComposerDraft();
  if (reuseSidebar) updateThreadSelection(previous, thread); else renderThreads();
  renderRequests();
  updateBusy(reuseSidebar ? thread.id : null);
}
const noteEditor = { target: null, saving: false };
function renderConversationNote() {
  const button = $('conversation-note');
  button.hidden = !state.thread;
  const text = preferences.conversationNotes?.[accessKey()]?.[conversationRoot(state.thread?.id)] || '';
  button.textContent = text || 'Add note'; button.dataset.empty = String(!text);
  button.title = text ? 'Edit note: ' + text : 'Add a conversation note';
}
$('conversation-note').onclick = () => {
  if (!state.thread || noteEditor.saving) return;
  const machine = accessKey(), threadId = conversationRoot(state.thread.id);
  const expected = preferences.conversationNotes?.[machine]?.[threadId] || '';
  noteEditor.target = { machine, threadId, expected };
  $('note-text').value = expected; $('delete-note').hidden = !expected; $('note-error').hidden = true;
  $('note-dialog').showModal(); $('note-text').focus();
};
async function saveConversationNote(text) {
  const target = noteEditor.target;
  if (!target || noteEditor.saving) return;
  noteEditor.saving = true;
  for (const control of $('note-form').elements) control.disabled = true;
  try {
    await savePreferences({ conversationNote: { ...target, text } });
    renderConversationNote(); $('note-dialog').close();
  } catch (error) { $('note-error').textContent = error.message; $('note-error').hidden = false; }
  finally { noteEditor.saving = false; for (const control of $('note-form').elements) control.disabled = false; }
}
$('note-form').onsubmit = event => { event.preventDefault(); return saveConversationNote($('note-text').value); };
$('delete-note').onclick = () => saveConversationNote('');
$('cancel-note').onclick = () => $('note-dialog').close();
$('note-dialog').oncancel = event => { if (noteEditor.saving) event.preventDefault(); };
$('note-dialog').onclose = () => { noteEditor.target = null; };

function timelinePosition() {
  return { top: $('timeline').scrollTop, following: timelineView.following && timelineAtBottom(), reading: timelineView.reading };
}
function restoreTimelinePosition(position) {
  setTimelineFollowing(position.following, position.reading?.isConnected ? position.reading : null);
  if (position.following) scrollToBottom();
  else $('timeline').scrollTop = position.top;
}
function rememberTimeline() {
  const view = state.historyView;
  if (!view || view.options !== state.options || view.threadId !== state.thread?.id || state.historyLoadFailed || state.offlineHistory) return;
  const rows = [...$('messages').children];
  const position = timelinePosition();
  const pending = rows.filter(row => row.dataset.itemId?.startsWith('pending-'));
  const items = pending.length ? new Map(state.items) : state.items;
  for (const row of pending) {
    restoreSuppressedPrompt(items.get(row.dataset.itemId));
    items.delete(row.dataset.itemId);
  }
  recentTimelines.delete(view.threadId);
  recentTimelines.set(view.threadId, {
    view, items, rows: pending.length ? rows.filter(row => !row.dataset.itemId?.startsWith('pending-')) : rows, context: pinnedMessages.context,
    cursor: state.turnCursor, position
  });
  if (recentTimelines.size > cachedTimelineLimit) recentTimelines.delete(recentTimelines.keys().next().value);
}
function restoreCachedTimeline(cached) {
  state.historyView = cached.view;
  state.items = cached.items;
  state.turnCursor = cached.cursor;
  $('older-turns').hidden = !cached.cursor;
  $('messages').replaceChildren(...cached.rows);
  for (const entry of $('messages').querySelectorAll('.changed-file-entry[open][aria-busy]')) updateFileDiff(entry, true);
  if (cached.context) { pinnedMessages.context = cached.context; $('messages').before(cached.context); }
}
function historyEpoch(turns) {
  for (const turn of turns) {
    const epoch = turn?.items?.find(item => item.historyEpoch)?.historyEpoch;
    if (epoch) return epoch;
  }
}
const pageHistoryEpoch = page => page.historyEpoch || historyEpoch(page.data);
function historyReset(view, epoch, previousEpoch) {
  const cached = epoch && (previousEpoch || view?.historyEpoch || view && historyEpoch(view.turns.values()));
  return cached && cached !== epoch;
}
const readLatestTurns = threadId => readTimelinePage({ threadId, sortDirection: 'desc', itemsView: 'full', limit: initialTurnLimit });
async function readInitialTurns(threadId, view, current, first) {
  const params = { threadId, sortDirection: 'desc', itemsView: 'full' };
  const readLatest = () => readLatestTurns(threadId);
  const latest = await (first || readLatest());
  if (!view || !current()) return latest;
  let epoch = pageHistoryEpoch(latest);
  if (historyReset(view, epoch)) return { ...latest, replaceCached: true, resetEpoch: epoch };
  if (!view.turns.size) return latest;
  let history = latest;
  const seen = new Set();
  const cachedEnds = new Map();
  const overlaps = turn => {
    if (!view.turns.has(turn.id)) return false;
    if (turn.historyStartRowId == null) return true;
    if (!cachedEnds.has(turn.id)) {
      const cached = view.turns.get(turn.id);
      let end = cached?.historyEndRowId ?? cached?.items?.at(-1)?.historyRowId ?? -Infinity;
      if (view.dirtyTurns.has(turn.id)) {
        for (const record of state.items.values()) {
          if (record.container === $('messages') && record.turnId === turn.id && Number.isSafeInteger(record.item.historyRowId)) end = Math.max(end, record.item.historyRowId);
        }
      }
      cachedEnds.set(turn.id, end);
    }
    // A ZCode turn can span multiple windows of native rows.
    return turn.historyStartRowId <= cachedEnds.get(turn.id) + 1;
  };
  while (history.nextCursor && !seen.has(history.nextCursor) && seen.size < historyRefreshPageLimit && !history.data.some(overlaps)) {
    seen.add(history.nextCursor);
    const page = await readTimelinePage({ ...params, cursor: history.nextCursor, limit: olderTurnStep });
    if (!current()) return latest;
    const pageEpoch = pageHistoryEpoch(page);
    if (historyReset(view, pageEpoch, epoch)) {
      const fresh = await readLatest();
      return { ...fresh, replaceCached: true, resetEpoch: pageHistoryEpoch(fresh) || pageEpoch };
    }
    epoch ||= pageEpoch;
    history = { ...history, data: [...history.data, ...page.data], nextCursor: page.nextCursor };
  }
  const overlap = history.data.findLastIndex(overlaps);
  if (overlap < 0) return { ...latest, replaceCached: true, draftHistory: history };
  if (overlap === history.data.length - 1 || !state.turnCursor) return history;
  const boundary = history.data[overlap], cachedStart = view.turns.get(boundary.id)?.historyStartRowId;
  if (cachedStart != null && (boundary.historyStartRowId == null || boundary.historyStartRowId < cachedStart)) return history;
  return { ...history, data: history.data.slice(0, overlap + 1), keepCursor: true, draftHistory: history };
}
function mergeHistoryTurn(older, newer) {
  const start = newer.historyStartRowId;
  if (!older || start == null || older.historyStartRowId >= start) return newer;
  const prefix = older.items.filter(item => item.historyRowId < start);
  const items = mergeHistoryRows({ ...older, items: prefix }, newer.items);
  return { ...older, historyEndRowId: newer.historyEndRowId, items };
}
function mergeHistoryItem(saved, incoming) {
  if (!saved) return incoming;
  if (typeof saved.historyEpoch === 'string' && saved.historyEpoch === incoming.historyEpoch &&
      saved.historySequence > incoming.historySequence) return saved;
  return { ...saved, ...incoming };
}
// Buffered ZCode rows can precede, overlap or follow the saved window.
function mergeHistoryRows(saved, incoming) {
  const rows = new Map(saved?.items?.map(item => [item.id, item]));
  for (const item of incoming) {
    rows.set(item.id, mergeHistoryItem(rows.get(item.id), item));
  }
  const items = [...rows.values()].sort((a, b) => (a.historyRowId ?? -1) - (b.historyRowId ?? -1));
  if (items[0]?.id.startsWith('pending-') && saved && historyPrompt({ ...saved, items })) items.shift();
  return items;
}
function mergeCompletedTurn(saved, completed) {
  const history = saved?.items || [];
  const incoming = completed.items || [];
  if (incoming.some(item => Number.isSafeInteger(item.historyRowId))) {
    return { ...saved, ...completed, items: mergeHistoryRows(saved, incoming) };
  }
  const positions = new Map(incoming.map((item, index) => [item.id, index]));
  const items = [];
  let next = 0;
  if (incoming[0]?.type === 'userMessage') {
    const original = history.find(item => item.type === 'userMessage');
    if (!original) items.push(incoming[next++]);
    else if (!positions.has(original.id) && confirmedHistoryPrompt({ item: incoming[0] }, saved)) next++;
    else if (original.id !== incoming[0].id && incoming[0].id.startsWith('pending-')) items.push(incoming[next++]);
  }
  // Keep history-only items and insert missing completion items before their next shared ID.
  for (const item of history) {
    const index = positions.get(item.id);
    if (index === undefined) { items.push(item); continue; }
    if (index < next) continue;
    while (next < index) items.push(incoming[next++]);
    items.push(mergeHistoryItem(item, incoming[index]));
    next = index + 1;
  }
  return { ...saved, ...completed, items: items.concat(incoming.slice(next)) };
}
function bufferedDraftTurns(reopening, events, completedTurn, deferred) {
  const turns = new Map();
  if (completedTurn) turns.set(completedTurn.id, completedTurn);
  if (deferred) turns.set(deferred.id, deferred);
  for (const { turnId, confirmed } of reopening) {
    if (!confirmed) continue;
    // The page can be older than confirmations received before its RPC reply.
    const items = new Map();
    for (const { method, params } of events) {
      if (method === 'item/completed' && params.turnId === turnId) {
        items.set(params.item.id, mergeHistoryItem(items.get(params.item.id), params.item));
      }
      if (method === 'turn/completed' && params.turn.id === turnId && !turns.has(turnId)) turns.set(turnId, params.turn);
    }
    if (!items.size) continue;
    const turn = { id: turnId, items: [...items.values()] };
    const completed = turns.get(turnId);
    turns.set(turnId, completed ? mergeCompletedTurn(turn, completed) : turn);
  }
  return turns;
}
function sameHistoryContent(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((value, i) => sameHistoryContent(value, b[i]));
  if (Array.isArray(b)) return false;
  // Native sequence numbers advance even when the item content is unchanged.
  const keys = value => typeof value.historyEpoch === 'string'
    ? Object.keys(value).filter(key => key !== 'historySequence') : Object.keys(value);
  const fields = keys(a);
  return fields.length === keys(b).length && fields.every(key => Object.hasOwn(b, key) && sameHistoryContent(a[key], b[key]));
}
function newHistoryView(thread, turns = new Map()) {
  return { options: state.options, threadId: thread.id, path: thread.path, cwd: thread.cwd, turns, dirtyTurns: new Set() };
}
function renderHistoryTurn(turn, prepend = false) {
  const items = turn.items || [], messages = $('messages');
  for (const item of prepend ? [...items].reverse() : items) renderItem(item, prepend, turn.id, messages, true, false, true);
  if (items.some(item => item?.type === 'fileChange')) placeFileSummary(renderFileSummary(turn.id), turn.id);
}
function recoverCompletedTurn(thread, completed) {
  // Replay only the affected end of the timeline, including any rows streamed since the last read.
  const view = state.historyView ||= newHistoryView(thread);
  if (!view.turns.has(completed.id)) view.turns.set(completed.id, null);
  const turns = new Map();
  for (const [id, turn] of view.turns) {
    if (id === completed.id || turns.size) turns.set(id, { ...turn, id, items: [] });
  }
  for (const element of $('messages').querySelectorAll('[data-item-id]')) {
    if (element.hidden) continue;
    const record = state.items.get(element.dataset.itemId);
    if (record?.element === element) turns.get(record.turnId)?.items.push(record.item);
  }
  applyInitialTurns({ data: [...turns.values()].reverse(), keepCursor: true }, thread, view, [completed]);
}
function restoreSuppressedPrompt(record) {
  if (!record) return;
  clearTimeout(record.promptConfirmationTimer);
  record.promptConfirmationTimer = null;
  record.promptConfirmationRetries = 0;
  if (!record.suppressedPrompt) return;
  record.suppressedPrompt.hidden = false;
  record.suppressedPrompt = null;
}
function adoptPendingPrompt(record, item) {
  restoreSuppressedPrompt(record);
  state.items.delete(record.item.id);
  const existing = state.items.get(item.id);
  if (existing && state.messageEdit?.record === existing) {
    record.element.remove();
    return;
  }
  existing?.element.remove();
  record.item = { ...record.item, ...item };
  record.element.dataset.itemId = item.id;
  if (state.messageEdit?.record === record) state.messageEdit.itemId = item.id;
  state.items.set(item.id, record);
}
const userPromptText = (item, separator = '\n') => (item.content || []).filter(part => part.type === 'text').map(part => part.text).join(separator);
const isHistoryPrompt = item => item.type === 'userMessage' && item.id && !item.id.startsWith('pending-');
function historyPrompt(turn) {
  if (turn && turn.historyStartRowId == null) return turn.items?.find(isHistoryPrompt);
}
function confirmedHistoryPrompt(record, turn) {
  const prompt = historyPrompt(turn);
  // Null marks a known mismatch. Undefined means history has no prompt yet.
  if (prompt) return userPromptText(prompt) === userPromptText(record.item) ? prompt : null;
}
async function readPromptTurn(turnId, threadId, current, page) {
  const params = { threadId, sortDirection: 'desc', itemsView: 'full' };
  const seen = new Set();
  // Draft recovery follows the target turn to its header, even across long histories.
  const verifyingDraft = Boolean(page);
  page ||= await rpc('thread/turns/list', { ...params, limit: 1 });
  const epoch = pageHistoryEpoch(page);
  let prompt, sourceCommandId;
  while (current()) {
    let found = false;
    for (const turn of page.data) {
      if (turn.id !== turnId) continue;
      found = true;
      // The header can be on the page immediately before the original prompt.
      const item = turn.items?.find(isHistoryPrompt);
      if (item) { prompt = item; sourceCommandId = turn.sourceCommandId; }
      if (turn.historyStartRowId == null && turn.statusKnown !== false) return prompt ? { ...turn, sourceCommandId: turn.sourceCommandId || sourceCommandId, items: [prompt] } : turn;
    }
    if (verifyingDraft && !found) return;
    const cursor = page.nextCursor;
    if (!cursor || seen.has(cursor) || !verifyingDraft && seen.size >= historyRefreshPageLimit) return;
    seen.add(cursor);
    page = await rpc('thread/turns/list', { ...params, cursor, limit: olderTurnLimit });
    if (historyReset(null, pageHistoryEpoch(page), epoch)) return null;
  }
}
const historyConfirmationRetryDelays = [500, 2000, 8000];
async function reconcilePendingPrompt(record, threadId, confirmed) {
  const provider = identityProvider(threadId);
  if (!supports('thread/turns/list', provider)) return;
  clearTimeout(record.promptConfirmationTimer);
  record.promptConfirmationTimer = null;
  if (!record.suppressedPrompt && confirmed) {
    const editor = state.messageEdit?.record;
    const keepConfirmed = editor === confirmed || (supportsNativeEdit(state.thread) && editor !== record);
    record.suppressedPrompt = (keepConfirmed ? record : confirmed).element;
    record.suppressedPrompt.hidden = true;
  }
  if (!state.connected || agentMetadata(provider)?.connected === false) return;
  if (record.confirmingPrompt) {
    record.retryPromptConfirmation = true;
    return;
  }
  const { turnId } = record, { options, selection } = state, pendingId = record.item.id;
  const samePrompt = () => state.options === options && state.thread?.id === threadId && state.items.get(pendingId) === record;
  const current = () => samePrompt() && state.selection === selection;
  record.confirmingPrompt = true;
  try {
    do {
      record.retryPromptConfirmation = false;
      let prompt;
      try {
        prompt = confirmedHistoryPrompt(record, await readPromptTurn(turnId, threadId, current));
      } catch (error) {
        trace('message.confirmation.failed', { threadId, turnId, error: error.message });
      }
      if (!current()) return;
      if (prompt === null) { restoreSuppressedPrompt(record); return; }
      if (!prompt) continue;
      adoptPendingPrompt(record, prompt);
      renderItem(prompt, false, turnId);
      updateMessageEdits();
      return;
    } while (record.retryPromptConfirmation);
  } finally {
    record.confirmingPrompt = false;
    if (!samePrompt()) restoreSuppressedPrompt(record);
    else if (record.suppressedPrompt && state.connected && agentMetadata(provider)?.connected !== false) {
      const retries = record.promptConfirmationRetries || 0, delay = historyConfirmationRetryDelays[retries];
      if (delay !== undefined) {
        record.promptConfirmationRetries = retries + 1;
        record.promptConfirmationTimer = setTimeout(() => {
          record.promptConfirmationTimer = null;
          if (samePrompt()) void reconcilePendingPrompt(record, threadId);
          else restoreSuppressedPrompt(record);
        }, delay);
      }
    }
  }
}
function retryPendingPrompts(turnId) {
  for (const record of state.items.values()) {
    if (record.suppressedPrompt && (turnId === undefined || record.turnId === turnId)) {
      record.promptConfirmationRetries = 0;
      void reconcilePendingPrompt(record, state.thread.id);
    }
  }
}
let offlineHistoryDatabase;
function openOfflineHistory() {
  return offlineHistoryDatabase ||= new Promise((resolve, reject) => {
    const request = indexedDB.open('remote-chat-history', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('chats').createIndex('savedAt', 'savedAt');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch(error => { offlineHistoryDatabase = null; throw error; });
}
async function readOfflineHistory(key) {
  const db = await openOfflineHistory();
  return new Promise((resolve, reject) => {
    const request = db.transaction('chats').objectStore('chats').get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
const offlineItemText = item => item.type === 'userMessage'
  ? item.content?.filter(part => part.type === 'text').map(part => part.text).join('')
  : item.text;
const offlineTextFields = (type, text) => type === 'userMessage' ? { content: [{ type: 'text', text }] } : { text };
function prependOfflineHistory(previous, turns, remaining) {
  const overlap = previous?.turns.findIndex(turn => turn.id === turns[0].id) ?? -1;
  if (overlap <= 0) return;
  const older = previous.turns.slice(Math.max(0, overlap + turns.length - savedTurnLimit), overlap);
  for (const { id, items: savedItems } of older.reverse()) {
    if (!remaining) break;
    const items = [];
    for (let index = savedItems.length - 1; remaining && index >= 0; index--) {
      const item = savedItems[index];
      const text = offlineItemText(item).slice(0, remaining);
      items.push({ ...item, ...offlineTextFields(item.type, text) });
      remaining -= text.length;
    }
    turns.unshift({ id, items: items.reverse() });
  }
}
async function writeOfflineHistory(key, snapshot, olderTextBudget = 0) {
  const db = await openOfflineHistory();
  const transaction = db.transaction('chats', 'readwrite');
  const store = transaction.objectStore('chats');
  if (!snapshot) store.delete(key);
  else {
    const save = () => {
      store.put({ ...snapshot, turns: snapshot.turns.filter(turn => turn.items.length) }, key);
      const count = store.count();
      count.onsuccess = () => {
        let excess = count.result - savedChatLimit;
        if (excess <= 0) return;
        const oldest = store.index('savedAt').openKeyCursor();
        oldest.onsuccess = () => {
          const cursor = oldest.result;
          if (!cursor || excess <= 0) return;
          store.delete(cursor.primaryKey); excess--; cursor.continue();
        };
      };
    };
    if (olderTextBudget && snapshot.turns.length) {
      const previous = store.get(key);
      previous.onsuccess = () => {
        prependOfflineHistory(previous.result, snapshot.turns, olderTextBudget);
        save();
      };
    } else save();
  }
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
  });
}
function cacheOfflineHistory(thread) {
  if (!canUseOffline() || !state.connected || state.offlineHistory || state.historyView?.threadId !== thread.id || state.historyLoadFailed) return;
  const turns = new Map([...state.historyView.turns.keys()].slice(-savedTurnLimit).map(id => [id, { id, items: [] }]));
  let remaining = 128 * 1024;
  for (let row = $('messages').lastElementChild; row; row = row.previousElementSibling) {
    const record = state.items.get(row.dataset.itemId);
    if (record?.element !== row) continue;
    const { item, turnId } = record;
    const turn = turns.get(turnId);
    if (!turn || item.id.startsWith('pending-')) continue;
    const { id, type, startedAtMs, completedAtMs } = item;
    if (!['userMessage', 'agentMessage', 'plan'].includes(type)) continue;
    const text = offlineItemText(item);
    if (typeof text !== 'string' || !text) continue;
    const clipped = text.slice(0, remaining);
    turn.items.unshift({ id, type, startedAtMs, completedAtMs, ...offlineTextFields(type, clipped) });
    remaining -= clipped.length;
    if (!remaining) break;
  }
  const snapshot = { thread: { ...sidebarThread(thread), cwd: thread.cwd }, savedAt: Date.now(), updatedAt: thread.updatedAt, turns: [...turns.values()] };
  writeOfflineHistory([accessKey(), thread.id], snapshot, state.turnCursor && turns.size < savedTurnLimit ? remaining : 0)
    .catch(error => trace('history.offline.cache.failed', { error: error.message }));
}
// Phones save the newest chats before anyone opens them. They then show at once, and can be read without a connection.
const recentChats = { count: 8, slow: 6000, timer: null, running: false };
function saveRecentChats(delay = 1500) {
  if (!api.mobile || !canUseOffline()) return;
  clearTimeout(recentChats.timer);
  recentChats.timer = setTimeout(() => {
    if (recentChats.running || !state.connected) return;
    if (state.connecting || state.loading) { saveRecentChats(); return; }
    recentChats.running = true;
    saveChangedChats().catch(error => trace('history.offline.recent.failed', { error: error.message })).finally(() => { recentChats.running = false; });
  }, delay);
}
async function saveChangedChats() {
  const options = state.options, machine = accessKey();
  const newest = [...new Map([...state.pinnedThreads.values(), ...state.threads].map(thread => [thread.id, thread])).values()]
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, recentChats.count);
  for (const thread of newest) {
    if (thread.id === state.thread?.id || thread.needsFolder || state.active.has(thread.id)) continue;
    const saved = await readOfflineHistory([machine, thread.id]);
    if (saved && (saved.updatedAt || 0) >= (thread.updatedAt || 0)) continue;
    // What the person does comes first.
    if (!state.connected || state.options !== options) return;
    if (state.loading || state.sending || document.hidden) { saveRecentChats(5000); return; }
    const started = performance.now();
    const history = await readLatestTurns(thread.id);
    if (state.options !== options) return;
    let remaining = 128 * 1024;
    const turns = history.data.map(({ id, items = [] }) => {
      const kept = [];
      for (const item of [...items].reverse()) {
        const text = ['userMessage', 'agentMessage', 'plan'].includes(item.type) && offlineItemText(item);
        if (typeof text !== 'string' || !text || !remaining) continue;
        const clipped = text.slice(0, remaining);
        kept.unshift({ id: item.id, type: item.type, startedAtMs: item.startedAtMs, completedAtMs: item.completedAtMs, ...offlineTextFields(item.type, clipped) });
        remaining -= clipped.length;
      }
      return { id, items: kept };
    }).reverse();
    if (turns.length && thread.id !== state.thread?.id) {
      await writeOfflineHistory([machine, thread.id], { thread: { ...sidebarThread(thread), cwd: thread.cwd }, savedAt: Date.now(), updatedAt: thread.updatedAt, turns }, history.nextCursor ? remaining : 0);
    }
    // A weak signal is needed for the chat on screen.
    if (performance.now() - started > recentChats.slow) return;
  }
}
async function showOfflineHistory(thread, selection) {
  const snapshot = await readOfflineHistory([accessKey(), thread.id]).catch(error => trace('history.offline.read.failed', { error: error.message }));
  if (selection !== state.selection || !snapshot?.turns?.length) return;
  const saved = { ...snapshot.thread, ...thread, cwd: thread.cwd || snapshot.thread.cwd };
  state.offlineHistory = 'cached';
  setThread(saved, true);
  applyInitialTurns({ data: [...snapshot.turns].reverse(), nextCursor: null }, saved, null);
}
function applyInitialTurns(history, thread, view, completions = [], previous) {
  const freshTurns = new Map();
  for (const turn of [...history.data].reverse()) freshTurns.set(turn.id, mergeHistoryTurn(freshTurns.get(turn.id), turn));
  const boundary = freshTurns.values().next().value;
  let cachedBoundary = view?.turns.get(boundary?.id);
  if (boundary?.historyStartRowId != null && view?.dirtyTurns.has(boundary.id)) {
    const items = [...state.items.values()]
      .filter(record => record.container === $('messages') && record.turnId === boundary.id && record.item.historyRowId < boundary.historyStartRowId)
      .map(record => record.item).sort((a, b) => a.historyRowId - b.historyRowId);
    if (items.length) cachedBoundary = { ...(cachedBoundary || boundary), historyStartRowId: cachedBoundary?.historyStartRowId, items };
  }
  const mergedBoundary = boundary && mergeHistoryTurn(cachedBoundary, boundary);
  if (mergedBoundary !== boundary) {
    freshTurns.set(boundary.id, mergedBoundary);
    if (previous?.id === boundary.id) previous = null;
  }
  // A retry can return a different subset of a turn, including one without its header.
  if (previous && (isTerminalTurn(previous) || previous.statusKnown === false)) {
    const items = (previous.items || []).filter(item => !item.id?.startsWith('pending-'));
    const saved = freshTurns.get(previous.id);
    freshTurns.set(previous.id, saved ? mergeCompletedTurn({ items }, saved) : { ...previous, items });
  }
  // A reconnect can deliver the completed turn before its history is readable.
  for (const completedTurn of completions) {
    freshTurns.set(completedTurn.id, mergeCompletedTurn(freshTurns.get(completedTurn.id), completedTurn));
  }
  const fresh = [...freshTurns.values()];
  const older = view ? [...view.turns.keys()] : [];
  const overlap = older.indexOf(fresh[0]?.id);
  const keepOlder = overlap > 0 || mergedBoundary !== boundary;
  let keep = Math.max(0, overlap), unchanged = 0;
  if (overlap >= 0) {
    while (unchanged < fresh.length && older[keep] === fresh[unchanged].id && !view.dirtyTurns.has(older[keep])) {
      const cached = view.turns.get(older[keep]), next = fresh[unchanged];
      if (!sameHistoryContent(cached, next)) break;
      for (const [index, item] of (next.items || []).entries()) {
        if (typeof item?.historyEpoch !== 'string' || !Number.isSafeInteger(item.historySequence)) continue;
        const previous = cached.items[index];
        if (previous.historySequence >= item.historySequence) continue;
        const record = state.items.get(item.id);
        if (record && record.item.historyEpoch === item.historyEpoch && record.item.historySequence === previous.historySequence) record.item.historySequence = item.historySequence;
        previous.historySequence = item.historySequence;
      }
      keep++; unchanged++;
    }
  }
  const position = state.historyView ? timelinePosition() : null;
  const messages = $('messages'), timeline = $('timeline');
  const replacing = older.length > keep || state.historyView && !view;
  const anchor = position && !position.following && replacing
    ? position.reading || [...messages.children].find(row => row.getBoundingClientRect().bottom > timeline.getBoundingClientRect().top)
    : null;
  const anchorTop = anchor?.getBoundingClientRect().top;
  if (state.historyView && overlap < 0) {
    hidePinContext(); messages.replaceChildren(); state.items.clear(); deferredMarkdown.clear();
  } else if (replacing) {
    const removed = new Set(older.slice(keep));
    for (const row of [...messages.children]) if (removed.has(row.dataset.turnId)) row.remove();
    for (const [id, record] of state.items) if (record.container === messages && removed.has(record.turnId)) state.items.delete(id);
  }
  for (const record of state.items.values()) {
    if (!record.item.id.startsWith('pending-') || !record.turnId) continue;
    const prompt = confirmedHistoryPrompt(record, freshTurns.get(record.turnId));
    if (prompt && !prompt.id.startsWith('pending-')) adoptPendingPrompt(record, prompt);
  }
  const turns = new Map(older.slice(0, keep).map(id => [id, view.turns.get(id)]));
  for (const turn of fresh.slice(unchanged)) {
    turns.set(turn.id, turn);
    renderHistoryTurn(turn);
  }
  state.historyView = newHistoryView(thread, turns);
  state.historyView.historyEpoch = history.resetEpoch || history.historyEpoch || view?.historyEpoch;
  for (const id of older.slice(0, Math.max(0, overlap))) if (view.dirtyTurns.has(id)) state.historyView.dirtyTurns.add(id);
  if (!keepOlder && !history.keepCursor) state.turnCursor = history.nextCursor;
  $('older-turns').hidden = !state.turnCursor;
  const latest = fresh.at(-1);
  setUnfinished(thread.id, latest);
  if (!messages.childElementCount && !state.turnCursor && latest?.status === 'interrupted' && !latest.items?.length) {
    const notice = document.createElement('p');
    notice.className = 'muted interrupted-empty';
    notice.dataset.turnId = latest.id;
    notice.textContent = 'The first message was interrupted before it was saved to this conversation.';
    messages.append(notice);
  }
  if (position) {
    const anchorId = anchor?.dataset.itemId;
    const replacement = anchor?.isConnected ? anchor : anchorId ? state.items.get(anchorId)?.element : [...messages.children].find(row => row.dataset.turnId === anchor?.dataset.turnId);
    restoreTimelinePosition(position);
    if (replacement && anchorTop !== undefined) timeline.scrollTop += replacement.getBoundingClientRect().top - anchorTop;
  } else scrollToBottom(true);
  observeHistoryImages();
}

async function openThread(thread, allowBusy = false, refreshHistory = false, { prefetched, recoverDrafts, completedTurn, handoffTurn } = {}) {
  const offline = !state.connected;
  if (offline && !canUseOffline() || state.commandBusy && !allowBusy) return;
  if (!offline && thread.needsFolder) {
    const project = projects.data.find(project => project.id === thread.projectId);
    if (project) return chooseSharedProjectFolder(project);
  }
  flushStreamedItems();
  closeMessageEdit({ save: true });
  const switching = state.thread?.id !== thread.id;
  const activeBeforeRead = state.active.get(thread.id);
  const keepOffline = !switching && state.offlineHistory === 'cached';
  const previousLoadingThread = switching && state.loading ? state.thread?.id : null;
  if (switching) rememberTimeline();
  const stored = recentTimelines.get(thread.id);
  const held = !offline && keepOffline && !refreshHistory && heldTimeline?.view.threadId === thread.id ? heldTimeline : null;
  if (!offline || switching) heldTimeline = null;
  if (held) held.position = timelinePosition();
  const cached = held || (!offline && switching && !refreshHistory && stored?.view.options === state.options ? stored : null);
  recentTimelines.delete(thread.id);
  if (!keepOffline && !recoverDrafts) setTimelineFollowing(true);
  pinnedMessages.jumping = null; state.olderHistory = null; $('older-turns').disabled = false;
  if (!recoverDrafts) { state.turnCursor = null; $('older-turns').hidden = true; }
  if (state.thread?.id !== thread.id) { saveComposerDraft(); drafts.target = null; }
  const selection = recoverDrafts ? state.selection : ++state.selection;
  imageLoads.clear(); historyImageObserver.disconnect(); $('image-preview-dialog').close();
  displayError();
  if (state.thread?.id !== thread.id) { state.images = []; renderImages(); }
  state.loading = true;
  state.historyLoadFailed = false;
  state.historyEvents = [];
  const pendingPrompts = [];
  let reopening = [];
  if (recoverDrafts) {
    for (const [id, record] of state.items) {
      if (!id.startsWith('pending-')) continue;
      const pending = unconfirmedDrafts.get(pendingDraftKey(thread.id, record.turnId));
      if (!pending?.reopened) continue;
      pending.temporaryId = id;
      pendingPrompts.push({ pending, item: record.item });
    }
  }
  if (held) restoreCachedTimeline(held);
  else if (keepOffline || recoverDrafts) state.historyView ||= newHistoryView(thread);
  else {
    state.historyView = null;
    state.offlineHistory = offline ? 'unavailable' : null;
    state.items = new Map();
    if (cached) restoreCachedTimeline(cached);
    else $('messages').replaceChildren();
  }
  try {
    if (offline) {
      setThread({ ...thread, cwd: thread.cwd || state.options.cwd }, true);
      if (!keepOffline) await showOfflineHistory(thread, selection);
      return;
    }
    setThread(thread, true);
    // Over a phone's connection each answer takes a while, so both questions go out together and the saved messages show until then.
    const latest = api.mobile && !recoverDrafts ? readLatestTurns(thread.id) : null;
    latest?.catch(() => {});
    if (latest && switching && !cached && !refreshHistory) {
      await showOfflineHistory(thread, selection);
      if (selection !== state.selection) return;
      updateBusy(thread.id);
      if (timelineView.following) scrollToBottom();
    }
    reopening = reopenedDrafts(thread.id);
    resumeQueueAfterNavigation(previousLoadingThread);
    if (cached) {
      for (const record of state.items.values()) if (record.pendingMarkdown) {
        markdown(record.body, record.pendingMarkdown.text, record.pendingMarkdown.deferImages, record);
      }
      restoreTimelinePosition(cached.position); observeHistoryImages();
    }
    const shared = !isLocal() && state.options?.sharedServer && threadProvider(thread) === 'codex';
    let result;
    try {
      result = !shared && prefetched || await rpc(shared ? 'thread/resume' : 'thread/read', { threadId: thread.id, ...(shared ? { excludeTurns: true } : { includeTurns: false, ...(refreshHistory ? { refreshSyncedHistory: true } : {}) }) });
      if (shared && selection === state.selection) { state.owned.add(thread.id); state.writerConflicts.delete(queueKey(thread.id)); }
    } catch (error) {
      if (!shared || !isWriterConflict(error)) throw error;
      if (selection !== state.selection) return;
      state.owned.delete(thread.id);
      state.writerConflicts.add(queueKey(thread.id));
      result = await rpc('thread/read', { threadId: thread.id, includeTurns: false });
    }
    if (selection !== state.selection) return;
    setThread(result.thread, true);
    if (threadProvider(result.thread) === 'zcode') requestTitle({ ...result.thread, preview: result.titlePrompt });
    const existing = recoverDrafts ? state.historyView : cached?.view;
    const view = existing && (existing.path == null || existing.path === result.thread.path) && existing.cwd === result.thread.cwd ? existing : null;
    const queue = state.queues.get(queueKey(thread.id));
    const recovery = queue && !composerSends.has(queue.key) && queue.messages.filter(message => message.pendingRevert && queue.retry?.message !== message);
    // A page that was asked for earlier may be older than an edit that has to be checked.
    const history = await readInitialTurns(thread.id, view, () => selection === state.selection, recovery?.length ? undefined : latest);
    if (selection !== state.selection) return;
    if (handoffTurn?.id && handoffTurn.status === 'inProgress' && state.active.get(thread.id) === handoffTurn.id &&
        !state.finished.has(handoffTurn.id) && !history.data.some(turn => turn.id === handoffTurn.id)) {
      history.data.unshift(handoffTurn);
    }
    const newest = history.data[0], send = composerSends.get(queueKey(thread.id));
    if (newest?.id) observedTurns.set(queueKey(thread.id), newest.id);
    const activeDuringRead = state.active.get(thread.id);
    const awaitingTurn = send?.stop ? send.edit.latestTurnId : workflows.get(thread.id)?.turnId;
    if (awaitingTurn && newest?.id === awaitingTurn && newest.id === activeDuringRead && isTerminalTurn(newest)) {
      handleNotification({ method: 'turn/completed', params: { threadId: thread.id, turn: newest } });
    }
    const keepLiveTurn = activeDuringRead && activeDuringRead !== activeBeforeRead && !state.finished.has(activeDuringRead)
      && !history.data.some(turn => turn.id === activeDuringRead);
    if (!keepLiveTurn) {
      clearActiveForHistory(thread.id);
      compacting.delete(thread.id);
      for (const turn of [...history.data].reverse()) {
        if (turn.historic) continue;
        const running = turn.status === 'inProgress' && !state.finished.has(turn.id);
        if (running) setActiveTurn(thread.id, turn);
        const last = turn.items?.at(-1);
        if (last?.type !== 'contextCompaction') continue;
        if (last.status ? last.status === 'inProgress' && (running || last.origin === 'manual' && result.thread.compacting) : running && Number.isFinite(last.startedAtMs) && last.completedAtMs == null) {
          compacting.set(thread.id, { itemId: last.id, turnId: turn.id });
        }
      }
    }
    if (!state.active.has(thread.id) && !composerTurnRunning()) activeStarts.delete(thread.id);
    const deferred = draftRefreshAfterLoad?.selection === selection && draftRefreshAfterLoad.completedTurn;
    let previous = !history.resetEpoch && completedTurn && view?.turns.get(completedTurn.id);
    // ZCode can reuse row IDs after a log reset. Only merge events from the current log.
    const epoch = history.resetEpoch || (reopening.length || completedTurn || state.historyEvents.length) && pageHistoryEpoch(history);
    const inEpoch = item => !item.historyEpoch || item.historyEpoch === epoch;
    const events = epoch ? state.historyEvents.filter(({ params }) => inEpoch(params.item || params)) : state.historyEvents;
    const completions = bufferedDraftTurns(reopening, events, completedTurn, deferred);
    if (epoch) {
      if (previous?.items?.some(item => !inEpoch(item))) previous = null;
      for (const [id, turn] of completions) {
        if (history.resetEpoch) {
          const saved = history.data.find(row => row.id === id);
          const items = (turn.items || []).filter(item => item.historyEpoch === epoch ||
            saved && item.id.startsWith('pending-') && confirmedHistoryPrompt({ item }, saved) === undefined);
          if (items.length) completions.set(id, { id, items });
          else completions.delete(id);
        } else if (turn.items?.some(item => !inEpoch(item))) completions.set(id, { ...turn, items: turn.items.filter(inEpoch) });
      }
    }
    reconcileSentDrafts(result.thread, history.draftHistory || history).catch(threadErrorHandler(thread.id));
    state.offlineHistory = null;
    if (previous && !history.data.length) {
      for (const turn of completions.values()) recoverCompletedTurn(thread, turn);
    } else applyInitialTurns(history, result.thread, history.replaceCached ? null : view, completions.values(), previous);
    if (deferred && !completions.has(deferred.id)) draftRefreshAfterLoad = null;
    else if (deferred) {
      const merged = state.historyView.turns.get(deferred.id);
      const delivered = completions.get(deferred.id);
      const saved = history.data.find(turn => turn.id === deferred.id);
      if (merged.items.some(item => item.type === 'userMessage') && workflowReply(merged) &&
          (workflowReply(delivered) || saved && isTerminalTurn(saved))) {
        draftRefreshAfterLoad = null;
      } else draftRefreshAfterLoad.completedTurn = delivered;
    }
    for (const { pending, item } of pendingPrompts) {
      if (pending.temporaryId && !pending.confirmed && !state.items.has(item.id)) renderItem(item, false, pending.turnId);
    }
    const buffered = state.historyEvents;
    state.historyEvents = null;
    for (const event of buffered) {
      const params = event.params || {}, version = params.item || params;
      const loaded = state.items.get(params.itemId || version.id)?.item;
      if (event.receivedSequence > history.receivedSequence ||
          loaded && loaded.historyEpoch === version.historyEpoch && loaded.historySequence < version.historySequence) handleNotification(event);
    }
    if (timelineView.following && !recoverDrafts) {
      scrollToBottom();
      if (machineView?.current() !== false) {
        if (!isManuallyUnread(thread.id)) setUnread(thread.id, false);
        setCompletion(thread.id); renderThreadIndicators(thread.id);
      }
    }
    cacheOfflineHistory(result.thread);
    if (recovery?.length) checkRevertedEdits(queue, recovery, history.nativePage || history.draftHistory || history, { selection }).catch(threadErrorHandler(thread.id));
    if (selection !== state.selection) return;
    if (threadErrors.get(thread.id)?.kind === 'history') clearScopedError(threadErrors, thread.id);
    if (api.mobile && api.draft(composerTarget())?.sendUnconfirmed) showError('Send was not confirmed. Check the conversation before retrying.');
  } catch (error) {
    if (selection !== state.selection) return;
    state.historyLoadFailed = true;
    for (const turn of bufferedDraftTurns(reopening, state.historyEvents || [], completedTurn).values()) recoverCompletedTurn(thread, turn);
    if (!recoverDrafts) { state.turnCursor = null; $('older-turns').hidden = true; }
    if (canUseOffline() && !state.historyView) await showOfflineHistory(state.thread, selection);
    if (selection !== state.selection) return;
    throw error;
  } finally {
    if (selection === state.selection) {
      state.loading = false; state.historyEvents = null;
      if (conversationFind?.selection === selection) runFind();
      updateBusy(thread.id);
      previousTimelineTop = $('timeline').scrollTop; previousTimelineSelection = selection;
      if (draftRefreshAfterLoad?.selection === selection) {
        const deferred = draftRefreshAfterLoad;
        draftRefreshAfterLoad = null;
        refreshReopenedDrafts(thread.id, deferred.completedTurn);
      }
      flushQueue(thread.id).catch(threadErrorHandler(thread.id));
      // Two short turns may not fill the screen, and then there is nothing to scroll.
      if (api.mobile && !state.historyLoadFailed) preloadOlderTurns();
    }
  }
}
function imagePath(source, workspace = state.thread?.cwd || $('workspace').value || '/') {
  if (source.startsWith('sandbox:')) source = source.slice(8);
  if (/^[a-z]:[\\/]/i.test(source)) source = 'file:///' + source.replace(/\\/g, '/');
  const cwd = workspace.replace(/\\/g, '/');
  const base = 'file://' + (cwd.startsWith('/') ? '' : '/') + encodeURI(cwd).replace(/#/g, '%23').replace(/\?/g, '%3F').replace(/\/$/, '') + '/';
  const url = new URL(source, base);
  if (url.protocol !== 'file:' || url.hostname) throw new Error('Only images on the connected machine are supported.');
  return decodeURIComponent(url.pathname).replace(/^\/([a-z]:\/)/i, '$1');
}
const pendingHistoryImages = new WeakMap();
const historyImageObserver = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting || !target.isConnected) continue;
    historyImageObserver.unobserve(target);
    const load = pendingHistoryImages.get(target);
    pendingHistoryImages.delete(target);
    target.removeAttribute('data-deferred-image');
    if (load) target.imageReady = load();
  }
}, { root: $('timeline'), rootMargin: '160px 0px' });
function observeHistoryImages() {
  historyImageObserver.disconnect();
  for (const figure of $('timeline').querySelectorAll('[data-deferred-image]')) historyImageObserver.observe(figure);
}
function messageImage(source, alt = 'Image', defer = false) {
  const figure = document.createElement('figure'); figure.className = 'message-figure';
  const image = document.createElement('img'); image.className = 'message-image'; image.alt = alt;
  const caption = document.createElement('figcaption'); caption.textContent = 'Loading image…';
  figure.append(caption);
  const options = state.options;
  const cwd = state.thread?.cwd || $('workspace').value || '/', provider = selectedProvider();
  const load = async () => {
    if (typeof source !== 'string' || !source) throw new Error('Image source is missing.');
    let url = source;
    if (!source.startsWith('data:')) {
      const file = imagePath(source, cwd);
      if (!imageLoads.has(file)) {
        if (imageLoads.size >= 20) imageLoads.delete(imageLoads.keys().next().value);
        const request = api.readImage(file, { provider }).catch(error => { if (imageLoads.get(file) === request) imageLoads.delete(file); throw error; });
        imageLoads.set(file, request);
      }
      url = await imageLoads.get(file);
    }
    if (options !== state.options) return;
    if (typeof url !== 'string' || url.length > 28 * 1024 * 1024 || !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(url)) throw new Error('Unsupported or oversized image.');
    const atBottom = $('timeline').scrollHeight - $('timeline').scrollTop - $('timeline').clientHeight < 180;
    image.src = url; figure.prepend(image);
    await image.decode();
    if (options !== state.options) return;
    image.tabIndex = 0; image.setAttribute('role', 'button'); image.title = 'Click to enlarge';
    image.onclick = event => { event.preventDefault(); $('image-preview').src = url; $('image-preview').alt = alt; $('image-preview-title').textContent = alt; $('image-preview-dialog').showModal(); };
    image.onkeydown = event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); image.click(); } };
    figure.replaceChildren(image);
    if (atBottom && figure.isConnected) scrollToBottom();
  };
  const start = () => load().catch(error => { if (options === state.options) { caption.textContent = `Could not load image: ${error.message}`; figure.replaceChildren(caption); } });
  if (defer) { figure.dataset.deferredImage = ''; pendingHistoryImages.set(figure, start); historyImageObserver.observe(figure); }
  else figure.imageReady = start();
  return figure;
}
$('close-image-preview').onclick = () => $('image-preview-dialog').close();
$('image-preview-dialog').onclose = () => $('image-preview').removeAttribute('src');
const markdownOptions = { ...marked.defaults, breaks: true };
function renderMarkdown(tokens, deferImages = false, textOnly = false) {
  const images = [];
  const renderer = new marked.Renderer();
  renderer.link = function(token) {
    if (/^[^/\\:?#]+\.[^/\\:?#]+:\d+(?::\d+)?$/.test(token.href)) token = { ...token, href: './' + token.href };
    return marked.Renderer.prototype.link.call(this, token);
  };
  renderer.image = token => { const index = images.push(token) - 1; return `<span data-codex-image="${index}"></span>`; };
  const fragment = DOMPurify.sanitize(marked.parser(tokens, { ...markdownOptions, renderer }), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ['p', 'br', 'strong', 'b', 'em', 'i', 's', 'del', 'a', 'ul', 'ol', 'li', 'pre', 'code', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'sup', 'sub', 'span'],
    ALLOWED_ATTR: ['href', 'title', 'colspan', 'rowspan', 'data-codex-image'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ALLOWED_URI_REGEXP: safeMessageLink
  });
  if (textOnly) return fragment.textContent;
  document.adoptNode(fragment);
  for (const pre of fragment.querySelectorAll('pre')) {
    const block = document.createElement('div'); block.className = 'code-block';
    const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'copy-code'; copy.textContent = 'Copy'; copy.setAttribute('aria-label', 'Copy code');
    copy.onclick = async () => {
      copy.disabled = true;
      try { await api.copyText((pre.querySelector('code') || pre).textContent); copy.textContent = 'Copied'; }
      catch { copy.textContent = 'Try again'; }
      finally { copy.disabled = false; }
      setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
    };
    pre.replaceWith(block); block.append(copy, pre);
  }
  for (const link of fragment.querySelectorAll('a[href]')) linkContexts.set(link, { machine: accessKey(), threadId: state.thread?.id, provider: threadProvider(state.thread), cwd: state.thread?.cwd || $('workspace').value });
  for (const placeholder of fragment.querySelectorAll('[data-codex-image]')) {
    const token = images[Number(placeholder.dataset.codexImage)];
    if (token) placeholder.replaceWith(state.offlineHistory ? document.createTextNode(token.text || 'Image') : messageImage(token.href, token.text || 'Image', deferImages)); else placeholder.remove();
  }
  return fragment;
}
const markdownBlockTypes = new Set(['paragraph', 'heading', 'hr', 'code', 'table', 'list', 'blockquote']);
const deferredMarkdown = new Set();
function markdown(body, text, deferImages = false, record = null) {
  text ||= '';
  const previous = record?.markdown;
  if (!record?.pendingMarkdown && previous?.text === text) return;
  const tokens = marked.lexer(text, { ...markdownOptions });
  if (!record) {
    body.replaceChildren(renderMarkdown(tokens, deferImages));
    return;
  }
  deferredMarkdown.delete(record);
  delete record.pendingMarkdown;
  const blocks = tokens.filter(token => token.type !== 'space' && token.type !== 'def');
  // Raw HTML can span blocks, and reference definitions can change earlier links.
  let canReuse = blocks.every(token => markdownBlockTypes.has(token.type));
  if (canReuse && text.includes('<')) marked.walkTokens(tokens, token => { if (token.type === 'html') canReuse = false; });
  const refs = JSON.stringify(tokens.links);
  const compatible = canReuse && previous?.blocks && previous.refs === refs;
  const unchanged = index => previous.blocks[index]?.raw === blocks[index].raw && previous.blocks[index].type === blocks[index].type;
  let keep = 0;
  if (compatible) while (keep < blocks.length && unchanged(keep)) keep++;
  const firstChanged = keep ? body.children[keep] : body.firstChild;
  const selection = selectedMarkdownTail(firstChanged);
  let displayed = blocks;
  if (selection) {
    const partial = compatible && text.startsWith(previous.text) && blocks.length >= previous.blocks.length
      ? renderUnselectedMarkdown(body, blocks, previous.blocks, selection, deferImages) : null;
    if (!partial || partial.selected.length) {
      record.pendingMarkdown = { text, deferImages, firstChanged, selected: partial?.selected };
      deferredMarkdown.add(record);
    }
    if (!partial) return;
    displayed = partial.displayed;
  } else if (!keep) body.replaceChildren(renderMarkdown(tokens, deferImages));
  else {
    const tail = renderMarkdown(blocks.slice(keep), deferImages);
    for (let node = firstChanged; node;) {
      const next = node.nextSibling;
      node.remove(); node = next;
    }
    body.append(tail);
  }
  record.markdown = { text, refs, blocks: canReuse && body.children.length === displayed.length ? displayed.map(({ raw, type }) => ({ raw, type })) : null };
}
function renderUnselectedMarkdown(body, blocks, previous, range, deferImages) {
  const selected = [], changes = [], displayed = [...blocks];
  const nodes = [...body.children];
  for (const [index, token] of blocks.entries()) {
    const node = nodes[index], old = previous[index];
    if (old?.raw === token.raw && old.type === token.type) continue;
    if (node && range.intersectsNode(node)) {
      if (!old || !token.raw.startsWith(old.raw)) return null;
      selected.push(node);
      displayed[index] = old;
    } else changes.push({ node, token });
  }
  if (changes.length) {
    const fragment = renderMarkdown(changes.map(change => change.token), deferImages);
    if (fragment.childElementCount !== changes.length) return null;
    for (const { node } of changes) {
      if (!node) break;
      node.replaceWith(fragment.firstElementChild);
    }
    while (fragment.firstChild?.nodeType === Node.TEXT_NODE) fragment.firstChild.remove();
    body.append(fragment);
  }
  return { selected, displayed };
}
function selectedMarkdownTail(firstChanged) {
  const selection = document.getSelection();
  if (!firstChanged?.parentNode || selection?.isCollapsed !== false) return null;
  const range = selection.getRangeAt(0);
  if (!range.intersectsNode(firstChanged.parentNode)) return null;
  for (let node = firstChanged; node; node = node.nextSibling) if (range.intersectsNode(node)) return range;
  return null;
}
$('timeline').addEventListener('dblclick', event => {
  if (event.shiftKey) return;
  const code = event.target.closest('.message-body code');
  const selection = document.getSelection();
  if (!code || selection?.isCollapsed !== false) return;
  const range = selection.getRangeAt(0);
  if (!range.intersectsNode(code)) return;
  const bounds = document.createRange();
  bounds.selectNodeContents(code);
  if (range.compareBoundaryPoints(Range.START_TO_START, bounds) < 0) range.setStart(bounds.startContainer, bounds.startOffset);
  if (range.compareBoundaryPoints(Range.END_TO_END, bounds) > 0) range.setEnd(bounds.endContainer, bounds.endOffset);
});
document.addEventListener('copy', event => {
  if (!event.clipboardData || event.target.closest?.('input,textarea,[contenteditable]')) return;
  const selection = document.getSelection();
  if (selection?.isCollapsed !== false) return;
  const text = selection.toString(), plain = text.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, '');
  if (plain === text || !plain) return;
  const range = selection.getRangeAt(0);
  const start = range.startContainer.nodeType === Node.ELEMENT_NODE ? range.startContainer : range.startContainer.parentElement;
  const body = start?.closest('.message.agentMessage')?.querySelector('.message-body');
  if (!body || !range.intersectsNode(body) || [...body.querySelectorAll('pre,.message-figure')].some(block => range.intersectsNode(block))) return;
  const bounds = document.createRange(); bounds.selectNodeContents(body);
  const content = range.cloneRange();
  if (range.compareBoundaryPoints(Range.START_TO_START, bounds) < 0) {
    const head = range.cloneRange(); head.setEnd(bounds.startContainer, bounds.startOffset);
    if (head.toString().trim()) return;
    content.setStart(bounds.startContainer, bounds.startOffset);
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, bounds) > 0) {
    const tail = range.cloneRange(); tail.setStart(bounds.endContainer, bounds.endOffset);
    if (tail.toString().trim()) return;
    content.setEnd(bounds.endContainer, bounds.endOffset);
  }
  const html = document.createElement('div'); html.append(content.cloneContents());
  for (const edge of ['firstChild', 'lastChild']) {
    let node = html;
    while (node.nodeType === Node.ELEMENT_NODE && node[edge]) {
      const child = node[edge];
      const empty = !child.textContent.trim() && !(child.nodeType === Node.ELEMENT_NODE && (child.matches('img,hr') || child.querySelector('img,hr')));
      if (empty) child.remove(); else node = child;
    }
  }
  event.clipboardData.setData('text/plain', plain);
  event.clipboardData.setData('text/html', html.innerHTML);
  event.preventDefault();
});
document.addEventListener('selectionchange', () => {
  const selection = document.getSelection();
  const range = selection?.isCollapsed === false ? selection.getRangeAt(0) : null;
  let updated = false;
  for (const record of [...deferredMarkdown]) {
    const { text, deferImages, firstChanged, selected } = record.pendingMarkdown;
    if (state.items.get(record.item.id) !== record || !record.body.isConnected) deferredMarkdown.delete(record);
    else if (!(selected ? selected.every(node => range?.intersectsNode(node)) : selectedMarkdownTail(firstChanged))) {
      markdown(record.body, text, deferImages, record);
      updated = true;
    }
  }
  if (updated) scrollToBottom();
});
function diffWordRanges(before, after) {
  if (before === after || before.length > 2400 || after.length > 2400) return [[], []];
  const words = text => [...text.matchAll(/\s+|[\p{L}\p{N}_$]+|[^\s\p{L}\p{N}_$]/gu)];
  const a = words(before), b = words(after);
  if (a.length > 180 || b.length > 180) return [[], []];
  const scores = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    scores[i][j] = a[i][0] === b[j][0] ? scores[i + 1][j + 1] + 1 : Math.max(scores[i + 1][j], scores[i][j + 1]);
  const removed = [], added = [];
  const addRange = (ranges, word) => {
    const end = word.index + word[0].length;
    if (ranges.at(-1)?.end === word.index) ranges.at(-1).end = end;
    else ranges.push({ start: word.index, end });
  };
  let i = 0, j = 0, common = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i][0] === b[j][0]) { common += a[i][0].trim().length; i++; j++; }
    else if (j < b.length && (i === a.length || scores[i][j + 1] >= scores[i + 1][j])) addRange(added, b[j++]);
    else addRange(removed, a[i++]);
  }
  const total = before.replace(/\s/g, '').length + after.replace(/\s/g, '').length;
  return total && 2 * common / total < 0.4 ? [[], []] : [removed, added];
}
function* buildDiff(patch, mount) {
  let inHunk = false;
  let oldLine = 0, newLine = 0;
  const rows = [];
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) inHunk = false;
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (line.startsWith('@@')) {
      inHunk = Boolean(header);
      if (header) { oldLine = Number(header[1]); newLine = Number(header[2]); }
    }
    const kind = line.startsWith('@@') ? 'diff-hunk' : line.startsWith('+') && (inHunk || !line.startsWith('+++')) ? 'diff-added' : line.startsWith('-') && (inHunk || !line.startsWith('---')) ? 'diff-removed' : '';
    let oldNumber = '', newNumber = '';
    if (inHunk && !header) {
      if (line.startsWith(' ')) { oldNumber = oldLine++; newNumber = newLine++; }
      else if (kind === 'diff-removed') oldNumber = oldLine++;
      else if (kind === 'diff-added') newNumber = newLine++;
    }
    rows.push({ line, kind, oldNumber, newNumber, metadata: !inHunk && !kind, ranges: [] });
    if (rows.length % 128 === 0) yield;
  }
  for (let index = 0; patch.length <= 180000 && index < rows.length;) {
    if (rows[index].kind !== 'diff-removed') { index++; continue; }
    const start = index;
    while (rows[index]?.kind === 'diff-removed') index++;
    const added = index;
    while (rows[index]?.kind === 'diff-added') index++;
    for (let pair = 0; pair < Math.min(added - start, index - added); pair++) {
      const before = rows[start + pair], after = rows[added + pair];
      [before.ranges, after.ranges] = diffWordRanges(before.line.slice(1), after.line.slice(1));
      if ((pair + 1) % 16 === 0) yield;
    }
  }
  const pre = document.createElement('pre');
  const hasHunks = rows.some(row => row.kind === 'diff-hunk');
  pre.classList.toggle('has-hunks', hasHunks);
  if (mount) {
    // Reserve the rendered height while rows are still arriving.
    pre.style.minBlockSize = rows.reduce((height, row) => height + (row.kind === 'diff-hunk' ? 8 : hasHunks && row.metadata ? 0 : 20), 0) + 'px';
    mount(pre);
  }
  let rendered = 0;
  for (const { line, kind, ranges, oldNumber, newNumber, metadata } of rows) {
    const span = document.createElement('span'); span.className = 'diff-line' + (kind ? ' ' + kind : '') + (metadata ? ' diff-metadata' : '');
    span.dataset.oldLine = String(oldNumber); span.dataset.newLine = String(newNumber);
    if (kind === 'diff-hunk') { span.title = line; span.setAttribute('aria-label', line); }
    let offset = 0;
    for (const range of ranges) {
      span.append(document.createTextNode(line.slice(offset, range.start + 1)));
      const changed = document.createElement('span'); changed.className = 'diff-word-change'; changed.textContent = line.slice(range.start + 1, range.end + 1);
      span.append(changed); offset = range.end + 1;
    }
    span.append(document.createTextNode(line.slice(offset) + '\n')); pre.append(span);
    if (++rendered % (mount ? 96 : 32) === 0) yield Boolean(mount);
  }
  if (mount) pre.style.minBlockSize = '';
  return pre;
}
function renderDiff(patch) {
  const work = buildDiff(patch);
  let result;
  do { result = work.next(); } while (!result.done);
  return result.value;
}
function moveDiffElement(parent, element, before) {
  // Native moves keep focus but collapse text selections.
  const selection = getSelection();
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  const selected = element.contains(anchorNode) || element.contains(focusNode);
  parent.moveBefore(element, before);
  if (selected && anchorNode?.isConnected && focusNode?.isConnected) selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
}
function firstChangedLine(patches) {
  let first = Infinity;
  for (const patch of patches) {
    let line = null, end = null;
    for (const row of patch.split('\n')) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(row);
      if (hunk) {
        line = Number(hunk[1]); end = line + Math.max(0, Number(hunk[2] ?? 1) - 1);
        if (!Number.isSafeInteger(line) || !Number.isSafeInteger(end)) line = null;
      } else if (row.startsWith('diff --git ') || row.startsWith('@@')) line = null;
      else if (line !== null) {
        if (row.startsWith('+') || row.startsWith('-')) first = Math.min(first, Math.max(1, Math.min(line, end)));
        if (row.startsWith(' ') || row.startsWith('+')) line++;
      }
    }
  }
  return Number.isFinite(first) ? first : 1;
}
const fileDiffJobs = new Map();
const deferredDiffSize = 24000;
let fileDiffFrame = null;
const fileDiffPatches = entry => entry.file.diffs.length ? entry.file.diffs : ['No textual diff reported.'];
const sameDiffPatches = (a, b) => a?.length === b.length && b.every((patch, index) => a[index] === patch);
function fileDiffPane(entry) {
  let body = entry.querySelector('.changed-file-content');
  if (!body) {
    body = document.createElement('div'); body.className = 'changed-file-content';
    const diff = document.createElement('div'); diff.className = 'changed-file-diff'; diff.tabIndex = 0;
    body.append(diff); entry.append(body);
  }
  return body.firstElementChild;
}
function applyFileDiff(entry, patches, updates) {
  const diff = fileDiffPane(entry);
  const replacing = diff.childElementCount > patches.length || updates.some(([index, pre]) => diff.children[index] && diff.children[index] !== pre);
  const top = replacing && diff.scrollTop, left = replacing && diff.scrollLeft;
  for (const [index, pre] of updates) {
    if (diff.children[index] === pre) continue;
    if (diff.children[index]) diff.children[index].replaceWith(pre); else diff.append(pre);
  }
  while (diff.children.length > patches.length) diff.lastElementChild.remove();
  if (replacing) { diff.scrollTop = top; diff.scrollLeft = left; }
  entry.renderedDiffs = patches;
  diff.setAttribute('aria-label', `Changes in ${entry.file.path}`);
}
function preserveDiffAnchor(entry, update) {
  const anchor = timelineView.reading;
  const after = entry.isConnected && anchor?.isConnected && !entry.contains(anchor) && (entry.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_FOLLOWING);
  const top = after ? anchor.getBoundingClientRect().top : null;
  update();
  if (top !== null) $('timeline').scrollTop += anchor.getBoundingClientRect().top - top;
}
function* buildFileDiff(entry, patches, mounting) {
  const updates = [];
  const mount = mounting ? pre => preserveDiffAnchor(entry, () => fileDiffPane(entry).append(pre)) : null;
  for (const [index, patch] of patches.entries()) {
    if (entry.renderedDiffs?.[index] !== patch) updates.push([index, yield* buildDiff(patch, mount)]);
  }
  return updates;
}
function flushFileDiffs() {
  fileDiffFrame = null;
  const deadline = performance.now() + 8;
  for (const [entry, { patches, work, mounting }] of fileDiffJobs) {
    const attached = $('messages').contains(entry);
    const current = sameDiffPatches(patches, fileDiffPatches(entry));
    if (!attached || !entry.open || !current) {
      fileDiffJobs.delete(entry);
      if (mounting) preserveDiffAnchor(entry, () => {
        const body = entry.querySelector('.changed-file-content');
        if (!body) return;
        const committed = entry.renderedDiffs?.length || 0;
        if (!committed) body.remove();
        else while (body.firstElementChild.childElementCount > committed) body.firstElementChild.lastElementChild.remove();
      });
      if (attached) {
        entry.removeAttribute('aria-busy');
        if (entry.open) updateFileDiff(entry, true);
      }
      if (performance.now() >= deadline) break;
      continue;
    }
    let result;
    do { result = work.next(); } while (!result.done && !result.value && performance.now() < deadline);
    if (!result.done) break;
    fileDiffJobs.delete(entry);
    preserveDiffAnchor(entry, () => applyFileDiff(entry, patches, result.value));
    entry.removeAttribute('aria-busy');
    break;
  }
  if (fileDiffJobs.size && fileDiffFrame === null) fileDiffFrame = requestAnimationFrame(flushFileDiffs);
}
function updateFileDiff(entry, deferred = false) {
  if (fileDiffJobs.has(entry)) return;
  const patches = fileDiffPatches(entry);
  if (sameDiffPatches(entry.renderedDiffs, patches)) {
    entry.removeAttribute('aria-busy');
    const diff = entry.querySelector('.changed-file-diff');
    const label = `Changes in ${entry.file.path}`;
    if (diff?.getAttribute('aria-label') !== label) diff?.setAttribute('aria-label', label);
    return;
  }
  const changes = [...patches.entries()].filter(([index, patch]) => entry.renderedDiffs?.[index] !== patch);
  if (deferred || changes.reduce((sum, [, patch]) => sum + patch.length, 0) >= deferredDiffSize) {
    const mounting = !entry.renderedDiffs || patches.length > entry.renderedDiffs.length && entry.renderedDiffs.every((patch, index) => patches[index] === patch);
    entry.setAttribute('aria-busy', 'true');
    fileDiffJobs.set(entry, { patches, work: buildFileDiff(entry, patches, mounting), mounting });
    if (fileDiffFrame === null) fileDiffFrame = requestAnimationFrame(flushFileDiffs);
    return;
  }
  applyFileDiff(entry, patches, changes.map(([index, patch]) => [index, renderDiff(patch)]));
}
function isTestFile(filePath) {
  return /(?:^|\/)(?:__tests__|tests?)(?:\/|$)|(?:^|\/)test_[^/]+$|[._-](?:test|spec)\.[^/]+$/i.test(filePath.replace(/\\/g, '/'));
}
function localFilePath(file) { return mapProjectPath(file, conversationSync.pathsMachine === accessKey() ? conversationSync.paths?.[state.thread?.projectId] : null); }
function changedFilePaths(file, cwd) {
  const path = file.replace(/\\/g, '/');
  const folder = cwd.replace(/\\/g, '/');
  const prefix = folder.replace(/\/+$/, '') + '/';
  const isWindows = /^(?:[a-z]:\/|\/\/)/i.test(folder);
  const isAbsolute = value => /^(?:[a-z]:\/|\/)/i.test(value);
  const inside = isWindows ? path.toLowerCase().startsWith(prefix.toLowerCase()) : path.startsWith(prefix);
  const relative = !isAbsolute(path) ? path : isAbsolute(folder) && inside ? path.slice(prefix.length) : null;
  const joined = prefix + path;
  const full = isAbsolute(path) ? file : isAbsolute(folder) ? (cwd.includes('\\') ? joined.replace(/\//g, '\\') : joined) : null;
  return { filename: path.split('/').at(-1), relative, full };
}
const filePathMenu = $('file-path-menu');
document.addEventListener('pointerdown', event => {
  if (filePathMenu.matches(':popover-open') && !filePathMenu.contains(event.target)) filePathMenu.hidePopover();
});
$('messages').addEventListener('contextmenu', event => {
  const summary = event.target.closest('.changed-file');
  const file = summary?.parentElement.file;
  if (!file) return;
  event.preventDefault();
  const paths = changedFilePaths(file.path, state.thread?.cwd || $('workspace').value);
  const menu = filePathMenu;
  for (const button of menu.children) {
    const value = paths[button.dataset.fileCopy];
    button.hidden = !value;
    button.onclick = async () => {
      menu.hidePopover();
      try { await api.copyText(value); } catch (error) { showError(error); }
    };
  }
  $('thread-menu').hidden = true; $('project-menu').hidden = true;
  if (!menu.matches(':popover-open')) menu.showPopover();
  menu.style.left = Math.max(0, Math.min(event.clientX, innerWidth - menu.offsetWidth)) + 'px';
  menu.style.top = Math.max(0, Math.min(event.clientY, innerHeight - menu.offsetHeight)) + 'px';
  menu.querySelector('button:not([hidden])')?.focus({ preventScroll: true });
});
function renderFileSummary(turnId) {
  if (!turnId) return;
  let card = [...$('messages').querySelectorAll('.changed-files')].find(element => element.dataset.turnId === turnId);
  const files = new Map();
  const records = [...state.items.values()].filter(record => record.turnId === turnId && record.item.type === 'fileChange' && record.item.status === 'completed')
    .sort((a, b) => a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  for (const record of records) {
    for (const [index, change] of (record.item.changes || []).entries()) {
      if (typeof change.path !== 'string') continue;
      const source = localFilePath(change.path), path = localFilePath(change.kind?.move_path || change.path);
      const file = files.get(source) || files.get(path) || { id: JSON.stringify([record.item.id, index]), added: 0, removed: 0, diffs: [], kind: change.kind?.type };
      if (change.kind?.move_path) files.delete(source);
      file.path = path;
      if (change.kind?.type === 'delete' || change.kind?.type === 'add') file.kind = change.kind.type;
      else if (change.kind?.move_path) file.kind = 'rename';
      let diff = typeof change.diff === 'string' ? change.diff.replace(/\r\n/g, '\n') : '';
      if (diff && ['add', 'delete'].includes(change.kind?.type)) {
        const lines = diff.replace(/\n$/, '').split('\n'); const added = change.kind.type === 'add';
        diff = `@@ ${added ? '-0,0 +1,' : '-1,'}${lines.length}${added ? '' : ' +0,0'} @@\n` + lines.map(line => (added ? '+' : '-') + line).join('\n');
      }
      let hunk = false;
      for (const line of diff.split('\n')) {
        if (line.startsWith('@@')) hunk = true;
        if (line.startsWith('diff --git ')) hunk = false;
        if (line.startsWith('+') && (hunk || !line.startsWith('+++'))) file.added++;
        if (line.startsWith('-') && (hunk || !line.startsWith('---'))) file.removed++;
      }
      if (diff) file.diffs.push(diff);
      files.set(path, file);
    }
  }
  if (!files.size) { card?.remove(); return; }
  if (!card) {
    card = document.createElement('details'); card.className = 'changed-files'; card.dataset.turnId = turnId; card.open = true;
    card.append(document.createElement('summary'), document.createElement('div')); $('messages').append(card);
  }
  const counts = (added, removed) => {
    const span = document.createElement('span'); span.className = 'change-counts'; span.title = 'Lines added and removed by recorded edits';
    const plus = document.createElement('span'); plus.className = 'diff-added'; plus.textContent = `+${added}`;
    const minus = document.createElement('span'); minus.className = 'diff-removed'; minus.textContent = `−${removed}`;
    span.append(plus, minus); return span;
  };
  card.firstElementChild.replaceChildren(document.createTextNode(`${files.size} file${files.size === 1 ? '' : 's'} changed`), counts([...files.values()].reduce((sum, file) => sum + file.added, 0), [...files.values()].reduce((sum, file) => sum + file.removed, 0)));
  const nonTestFiles = [...files.values()].filter(file => !isTestFile(file.path));
  if (nonTestFiles.length !== files.size) {
    const summary = document.createElement('span'); summary.className = 'change-non-test-summary';
    summary.append(document.createTextNode(`Excluding tests: ${nonTestFiles.length} file${nonTestFiles.length === 1 ? '' : 's'}`), counts(nonTestFiles.reduce((sum, file) => sum + file.added, 0), nonTestFiles.reduce((sum, file) => sum + file.removed, 0)));
    card.firstElementChild.append(summary);
  }
  const rows = card.lastElementChild;
  const entries = new Map([...rows.children].map(entry => [entry.dataset.fileId, entry]));
  let next = rows.firstElementChild;
  const context = { machine: accessKey(), threadId: state.thread?.id, cwd: state.thread?.cwd || $('workspace').value, provider: threadProvider(state.thread), clampLine: true };
  const shouldExpand = entry => preferences.skipTestDiffs === false || !isTestFile(entry.dataset.path);
  const updateToggleTitle = () => { card.firstElementChild.title = [...rows.children].some(entry => shouldExpand(entry) && !entry.open) || !card.querySelector('.changed-file-entry[open]') ? 'Expand all file diffs' : 'Collapse all file diffs'; };
  card.firstElementChild.onclick = event => {
    event.preventDefault();
    const entries = [...rows.children];
    const expand = !card.open || entries.some(entry => shouldExpand(entry) && !entry.open);
    card.open = true; card.expandAll = expand;
    for (const entry of entries) {
      if (!expand || shouldExpand(entry)) entry.open = expand;
    }
    setTimelineFollowing(false, expand ? card : null);
    const opened = entries.filter(entry => entry.open);
    const pendingSize = opened.reduce((size, entry) => size + fileDiffPatches(entry)
      .reduce((total, patch, index) => total + (entry.renderedDiffs?.[index] === patch ? 0 : patch.length), 0), 0);
    if (pendingSize >= deferredDiffSize) {
      const { top, bottom } = $('timeline').getBoundingClientRect();
      const ordered = opened.map(entry => {
        const rect = entry.firstElementChild.getBoundingClientRect();
        return { entry, distance: Math.max(top - rect.bottom, rect.top - bottom, 0) };
      }).sort((a, b) => a.distance - b.distance);
      for (const { entry } of ordered) updateFileDiff(entry, true);
    } else for (const entry of opened) updateFileDiff(entry);
    updateToggleTitle();
  };
  for (const file of files.values()) {
    let entry = entries.get(file.id);
    entries.delete(file.id);
    if (!entry) {
      entry = document.createElement('details'); entry.className = 'changed-file-entry'; entry.dataset.fileId = file.id;
      const summary = document.createElement('summary'); summary.className = 'changed-file'; entry.append(summary);
      const name = document.createElement('span'); name.className = 'changed-file-name';
      const open = document.createElement('button'); open.type = 'button'; open.className = 'icon-button open-changed-file';
      open.title = 'Open in editor at first change'; open.setAttribute('aria-label', 'Open in editor');
      open.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M10 14 21 3M21 14v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h6"/></svg>';
      open.onclick = async event => {
        event?.preventDefault(); event?.stopPropagation();
        const href = entry.file.path.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/') + '#L' + firstChangedLine(entry.file.diffs);
        try { await api.openLink(href, context); } catch (error) { showError(error); }
      };
      summary.append(name, open, document.createElement('small'));
      summary.onclick = () => { card.expandAll = false; };
      entry.open = Boolean(card.expandAll) && (preferences.skipTestDiffs === false || !isTestFile(file.path));
      entry.ontoggle = () => {
        if (!entry.isConnected) return;
        if (entry.open) { setTimelineFollowing(false, card.expandAll ? card : entry); updateFileDiff(entry); }
        else if (timelineView.reading === entry) timelineView.reading = null;
        updateToggleTitle();
      };
    }
    entry.file = file; entry.dataset.path = file.path;
    const fileSummary = entry.firstElementChild; fileSummary.title = file.path;
    const name = fileSummary.querySelector('.changed-file-name');
    const prefix = (context.cwd || '').replace(/\\/g, '/').replace(/\/$/, '') + '/';
    const path = file.path.replace(/\\/g, '/'); name.textContent = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    const kind = fileSummary.querySelector('small'); kind.textContent = file.kind === 'add' ? 'Added' : file.kind === 'delete' ? 'Deleted' : file.kind === 'rename' ? 'Renamed' : 'Modified';
    fileSummary.querySelector('.open-changed-file').disabled = file.kind === 'delete';
    const previousCounts = fileSummary.querySelector('.change-counts');
    if (previousCounts) previousCounts.replaceWith(counts(file.added, file.removed)); else fileSummary.append(counts(file.added, file.removed));
    if (entry !== next) {
      if (entry.parentNode === rows) moveDiffElement(rows, entry, next); else rows.insertBefore(entry, next);
    }
    next = entry.nextElementSibling;
    if (entry.open) updateFileDiff(entry);
  }
  for (const entry of entries.values()) entry.remove();
  updateToggleTitle();
  return card;
}
function placeFileSummary(card, turnId) {
  if (!card || card.open && card.querySelector('.changed-file-entry[open]')) return;
  let last = $('messages').lastElementChild;
  while (last && (last === card || last.dataset.turnId !== turnId)) last = last.previousElementSibling;
  if (last && last.nextElementSibling !== card) moveDiffElement($('messages'), card, last.nextElementSibling);
}
const helperMarks = { running: '◌', completed: '✓', failed: '×', stopped: '■' };
const helperTitle = item => item.helper.title || item.command?.split(/\r?\n/)[0] || 'Background agent';
function helperTime(helper) {
  const seconds = Math.max(0, Math.round(((helper.endedAtMs || Date.now()) - helper.startedAtMs) / 1000)), minutes = Math.floor(seconds / 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}
function helperFacts(helper) {
  const { steps, tokens } = helper;
  return [steps ? `${steps} ${steps === 1 ? 'step' : 'steps'}` : '', tokens >= 1000 ? `${Math.round(tokens / 1000)}k tokens` : '', helper.status === 'running' ? '' : helperTime(helper)].filter(Boolean);
}
function helperText({ helper, arguments: input, command, aggregatedOutput }) {
  const task = input?.prompt || command;
  return [task && `Task\n${task}`, (helper.report || command && aggregatedOutput) && `Report\n${helper.report || aggregatedOutput}`].filter(Boolean).join('\n\n') || 'No details yet.';
}
let helperClock;
/** What works in the background for the open chat, as in the terminal. The steps themselves stay in the activity log. */
// A failure is only announced once. Whoever opens the chat later has to see why it does not go on.
function setUnfinished(threadId, turn) {
  const stopped = turn?.statusKnown !== false && stopsQueue(turn?.status) && turn.items?.length !== 0;
  state.unfinished = stopped ? { threadId, status: turn.status, reason: String(turn.error?.message || '').split('\n')[0].trim() } : null;
  renderUnfinished();
}
function renderUnfinished() {
  const note = $('unfinished'), { threadId, status, reason } = state.unfinished || {};
  note.hidden = !threadId || threadId !== state.thread?.id || state.active.has(threadId);
  if (note.hidden) return;
  const text = `${status === 'failed' ? 'This answer stopped because of a problem.' : 'This answer was stopped before it was finished.'}${reason ? ' ' + reason : ''} Nothing is running now. Send a message to go on.`;
  if (note.textContent === text) return;
  note.textContent = text;
  scrollToBottom();
}
function renderHelpers() {
  const bar = $('helpers'), list = bar.lastElementChild, turnId = state.active.get(state.thread?.id);
  const helpers = turnId ? [...state.items.values()].filter(record => record.turnId === turnId && record.item.helper).map(record => record.item) : [];
  const hidden = !helpers.length;
  if (bar.hidden !== hidden) bar.hidden = hidden;
  const running = helpers.filter(item => item.helper.status === 'running');
  clearTimeout(helperClock);
  if (hidden) { list.replaceChildren(); bar.open = false; return; }
  const agents = running.filter(item => item.helper.kind !== 'command').length, commands = running.length - agents, rest = helpers.length - running.length;
  bar.firstElementChild.textContent = [agents && `${agents} ${agents === 1 ? 'agent' : 'agents'} working`, commands && `${commands} ${commands === 1 ? 'command' : 'commands'} running`, rest && `${rest} done`].filter(Boolean).join(' · ');
  bar.classList.toggle('busy', running.length > 0);
  const rows = new Map([...list.children].map(row => [row.dataset.helper, row]));
  // What still works comes first.
  const ordered = [...running, ...helpers.filter(item => !running.includes(item))];
  for (const [index, item] of ordered.entries()) {
    const { helper } = item;
    let row = rows.get(item.id);
    if (!row) {
      row = document.createElement('details'); row.className = 'helper'; row.dataset.helper = item.id;
      const summary = document.createElement('summary'), text = document.createElement('span'), body = document.createElement('pre');
      for (const [parent, name] of [[summary, 'mark'], [text, 'title'], [text, 'activity']]) { const part = document.createElement('span'); part.className = 'helper-' + name; parent.append(part); }
      text.className = 'helper-text'; const time = document.createElement('span'); time.className = 'helper-time';
      summary.append(text, time); row.append(summary, body);
    }
    rows.delete(item.id);
    row.dataset.status = helper.status;
    const set = (selector, text) => { const part = row.querySelector(selector); if (part.textContent !== text) part.textContent = text; };
    const doing = { completed: 'Done', failed: 'Failed', stopped: 'Stopped' }[helper.status] || helper.activity || (helper.kind === 'command' ? 'Running' : 'Thinking');
    set('.helper-mark', helper.status === 'running' ? '' : helperMarks[helper.status]); set('.helper-title', helperTitle(item));
    set('.helper-activity', [doing, ...helperFacts({ ...helper, status: 'running' })].join(' · ')); set('.helper-time', helperTime(helper)); set('pre', helperText(item));
    if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
  }
  for (const row of rows.values()) row.remove();
  if (running.length) helperClock = setTimeout(renderHelpers, 1000);
}
function renderToolBody(record, deferImages) {
  const { item, body } = record;
  if (item.helper) {
    body.textContent = helperText(item);
  } else if (item.type === 'commandExecution') {
    body.textContent = (item.command || 'Command') + '\n\n' + (item.aggregatedOutput || (isLocal() ? 'Running locally…' : 'Running on the server…'));
  } else if (item.type === 'fileChange') {
    body.textContent = item.changes?.map(change => `${change.path}\n${change.diff || ''}`).join('\n\n') || '';
  } else if (item.type === 'reasoning') {
    body.textContent = (item.summary || []).join('\n');
  } else if (item.type === 'contextCompaction') {
    body.textContent = 'Condenses earlier messages so the conversation can continue.';
  } else {
    const output = item.result || item.output || item.contentItems || item.arguments || item;
    const content = Array.isArray(output) ? output : output.content || [];
    const images = Array.isArray(content) ? content.filter(part => ['image', 'input_image', 'inputImage'].includes(part.type)) : [];
    body.textContent = JSON.stringify(output, (key, value) => value && ['image', 'input_image', 'inputImage'].includes(value.type) ? { type: value.type, image: '[Image data]' } : value, 2);
    for (const part of images) body.append(messageImage(part.image_url || part.imageUrl || part.url || (part.data ? `data:${part.mimeType};base64,${part.data}` : null), 'Tool image', deferImages));
    if (!deferImages && images.length && !record.hasImages) {
      record.element.open = true;
      record.group.open = true;
      record.hasImages = true;
    }
  }
}
function renderItem(item, prepend = false, turnId = null, container = $('messages'), fromHistory = false, streaming = false, historyBatch = false) {
  if (item?.type === 'userMessage' && !item.historic) item = cleanHandoffItem(item, activeHandoff(state.thread?.id));
  if (!item?.id) return;
  const anchor = historyBatch ? null : timelineView.reading;
  const anchorTop = anchor?.isConnected && anchor.checkVisibility() ? anchor.getBoundingClientRect().top : null;
  let record = state.items.get(item.id);
  if (typeof item.historyEpoch === 'string' && Number.isSafeInteger(item.historySequence)) {
    const pending = streamedItems.get(item.id);
    if (fromHistory && pending && pending.options === state.options && pending.selection === state.selection && pending.threadId === state.thread?.id) {
      if (pending.item.historyEpoch === item.historyEpoch && pending.item.historySequence > item.historySequence) item = pending.item;
      streamedItems.delete(item.id);
    }
    if (record && record.item.historyEpoch === item.historyEpoch && record.item.historySequence > item.historySequence) item = record.item;
  }
  const moved = record?.container !== container;
  const isMessage = ['userMessage', 'agentMessage', 'plan', 'exitedReviewMode', 'imageView', 'imageGeneration'].includes(item.type);
  if (!isMessage && !['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'reasoning', 'webSearch', 'collabAgentToolCall', 'functionCallOutput', 'contextCompaction'].includes(item.type)) return;
  if (!record) {
    const element = document.createElement(isMessage ? 'article' : 'details');
    element.dataset.itemId = item.id;
    element.className = isMessage ? `message ${item.type}` : 'tool';
    const label = document.createElement(isMessage ? 'div' : 'summary');
    label.className = 'message-label';
    const body = document.createElement(isMessage ? 'div' : 'pre');
    body.className = 'message-body';
    element.append(label, body);
    record = { element, label, body, item };
    state.items.set(item.id, record);
  }
  if (moved || prepend) {
    const { element } = record;
    const previousGroup = record.group;
    if (isMessage) {
      if (prepend && !moved) moveThreadRow(container, element, container.firstChild);
      else if (prepend) container.prepend(element);
      else container.append(element);
    } else {
      let neighbor = container[prepend ? 'firstElementChild' : 'lastElementChild'];
      if (neighbor?.classList.contains('changed-files')) neighbor = neighbor[prepend ? 'nextElementSibling' : 'previousElementSibling'];
      let group = neighbor?.classList.contains('activity-log') && neighbor.dataset.turnId === (turnId || '') ? neighbor : null;
      if (!group) {
        group = document.createElement('details'); group.className = 'activity-log'; group.dataset.turnId = turnId || '';
        const summary = document.createElement('summary'); summary.title = 'Show or hide full activity log';
        const entries = document.createElement('div'); entries.className = 'activity-items';
        group.append(summary, entries);
        group.ontoggle = () => {
          if (!group.open) return;
          for (const tool of entries.children) if (tool.open) tool.ontoggle?.();
        };
        if (prepend) container.prepend(group); else container.append(group);
      }
      group.lastElementChild[prepend ? 'prepend' : 'append'](element);
      record.group = group;
    }
    if (previousGroup && !previousGroup.lastElementChild.children.length) previousGroup.remove();
    record.container = container;
    if (record.pinContext && container === $('messages')) {
      if (pinnedMessages.context === record.pinContext) hidePinContext();
      delete record.pinContext;
    }
  }
  record.item = { ...record.item, ...item };
  if (turnId) { record.turnId = turnId; record.element.dataset.turnId = turnId; }
  item = record.item;
  if (item.type === 'userMessage') {
    if (record.label.dataset.type !== item.type) { record.label.textContent = 'You'; record.label.dataset.type = item.type; }
    if (record.turnId && !item.historic && !record.label.querySelector('.edit-message')) {
      const edit = document.createElement('button'); edit.type = 'button'; edit.className = 'edit-message'; edit.textContent = 'Edit & resend';
      edit.dataset.turnId = record.turnId;
      edit.title = 'Edit and resend in this conversation';
      edit.onclick = () => openMessageEdit(record);
      record.label.append(edit);
    }
    const edit = record.label.querySelector('.edit-message');
    if (edit) edit.dataset.canEdit = String(item.canEdit === true);
    record.body.replaceChildren();
    for (const part of item.content || []) {
      if (part.type === 'text') record.body.append(document.createTextNode(part.text));
      else if (part.type === 'image' || part.type === 'localImage') record.body.append(messageImage(part.url || part.path, 'Attached image', fromHistory));
    }
  } else if (isMessage) {
    if (record.label.dataset.type !== item.type) {
      record.label.replaceChildren(); record.label.dataset.type = item.type;
      const mark = document.createElement('span');
      mark.className = 'mini-mark'; mark.textContent = '›_';
      record.label.append(mark, document.createTextNode(item.type === 'plan' ? 'Plan' : agentName(item.provider || threadProvider(state.thread))));
    }
    if (item.type === 'imageView' || item.type === 'imageGeneration') {
      record.body.replaceChildren();
      const source = item.path || item.savedPath || (item.result ? `data:image/png;base64,${item.result}` : null);
      if (source) record.body.append(messageImage(source, item.type === 'imageView' ? 'Image preview' : 'Generated image', fromHistory));
      else record.body.textContent = item.failure?.message || (item.status === 'inProgress' ? 'Generating image…' : 'Image is unavailable.');
    } else {
      markdown(record.body, item.type === 'exitedReviewMode' ? item.review : item.text, fromHistory, record);
      if (item.type === 'agentMessage' && item.delivery === 'async' && !item.historic && Array.isArray(item.questions) && item.questions.length) renderAsyncQuestions(record);
    }
  } else if (item.type === 'commandExecution' && !item.helper) {
    const command = item.command || 'Command';
    record.label.textContent = `${item.status === 'inProgress' ? '◌' : item.exitCode ? '×' : '✓'} ${command.split(/\r?\n/)[0]}`;
    record.label.title = 'Expand command and output';
  } else if (item.type === 'fileChange') {
    record.label.textContent = `Files · ${item.status || 'Updating'}`;
  } else if (item.type === 'reasoning') {
    record.label.textContent = 'Thinking';
  } else if (item.type === 'contextCompaction') {
    record.label.textContent = { failed: 'Context compaction failed', interrupted: 'Context compaction stopped' }[item.status] || 'Context compaction';
  } else if (item.helper) {
    record.label.textContent = `${helperMarks[item.helper.status] || '◌'} ${helperTitle(item)}${helperFacts(item.helper).map(fact => ' · ' + fact).join('')}`;
    record.label.title = 'Expand task and report';
  } else {
    record.label.textContent = item.type === 'functionCallOutput' ? `${item.namespace || ''} ${item.name || 'Tool result'}` : `${item.server || ''} ${item.tool || item.type} · ${item.status || ''}`;
  }
  if (item.helper && !historyBatch) renderHelpers();
  if (!isMessage) {
    const deferOutput = item.type === 'commandExecution' || item.type === 'reasoning';
    const canRender = () => record.element.open && (!deferOutput || record.group.open);
    if ((fromHistory || deferOutput) && !canRender()) {
      record.element.ontoggle = () => {
        if (!canRender()) return;
        record.element.ontoggle = null;
        renderToolBody(record, fromHistory);
      };
    } else {
      record.element.ontoggle = null;
      renderToolBody(record, fromHistory);
    }
  }
  if (isMessage) {
    record.startedAtMs = item.startedAtMs ?? record.startedAtMs;
    record.completedAtMs = item.completedAtMs ?? record.completedAtMs;
    const timestamp = record.startedAtMs ?? record.completedAtMs;
    const date = typeof timestamp === 'number' && timestamp > 0 ? new Date(timestamp) : null;
    if (!record.time) { record.time = document.createElement('time'); record.time.className = 'message-time'; }
    if (date && Number.isFinite(date.getTime())) {
      record.time.dateTime = date.toISOString(); record.time.textContent = messageDateFormat.format(date);
    } else { record.time.removeAttribute('datetime'); record.time.textContent = 'Time unavailable'; }
    record.element.removeAttribute('title');
    if (item.type === 'userMessage' && !record.time.hasAttribute('datetime')) record.time.remove();
    else if (record.time.parentNode !== record.label) record.label.insertBefore(record.time, record.label.querySelector('.edit-message,.message-pin'));
  }
  if (isMessage && record.turnId && !item.id.startsWith('pending-')) {
    if (!record.pinButton) {
      record.pinButton = document.createElement('button'); record.pinButton.type = 'button'; record.pinButton.className = 'message-pin'; record.pinButton.innerHTML = pinIcon;
      record.pinButton.onclick = () => {
        if (state.items.get(record.item.id) !== record) return;
        const content = record.body.cloneNode(true); content.querySelectorAll('.copy-code').forEach(button => button.remove());
        const preview = `${record.item.type === 'userMessage' ? 'You' : agentName()}: ${content.textContent.trim().replace(/\s+/g, ' ') || 'Image'}`.slice(0, 200);
        return saveMessagePin({ itemId: record.item.id, turnId: record.turnId, preview }, !currentMessagePins().some(pin => pin.itemId === record.item.id)).catch(showError);
      };
    }
    if (record.pinButton.parentNode !== record.label) record.label.append(record.pinButton);
    updateMessagePinButton(record);
  }
  if (record.group) record.group.firstElementChild.textContent = record.group.lastElementChild.lastElementChild.firstElementChild.textContent;
  if (!historyBatch) {
    const card = item.type === 'fileChange' ? renderFileSummary(record.turnId)
      : !streaming || moved ? [...$('messages').querySelectorAll('.changed-files')].find(element => element.dataset.turnId === record.turnId) : null;
    if (!streaming || moved) placeFileSummary(card, record.turnId);
  }
  if (anchorTop !== null && anchor.isConnected && anchor.checkVisibility()) $('timeline').scrollTop += anchor.getBoundingClientRect().top - anchorTop;
  return record;
}

function renderImages() {
  restoreComposerReasoning();
  $('attachments').replaceChildren();
  $('attachments').hidden = !state.images.length;
  for (const entry of state.images) {
    const card = document.createElement('div'); card.className = 'attachment';
    if (entry.url) {
      const image = document.createElement('img'); image.src = entry.url; image.alt = entry.name; card.append(image);
    }
    const label = document.createElement('span'); label.textContent = entry.url ? entry.name : 'Reading…'; card.append(label);
    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '×'; remove.setAttribute('aria-label', `Remove ${entry.name}`);
    remove.onclick = () => { if (composerSending()) return; state.images = state.images.filter(image => image !== entry); renderImages(); updateBusy(); };
    card.append(remove); $('attachments').append(card);
  }
  saveComposerDraft();
}
function addImages(files) {
  if (composerSending() || state.loading) return;
  for (const file of files) {
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) { showError('Choose PNG, JPEG, WebP, or GIF images.'); continue; }
    if (!file.size || state.images.length >= 10 || file.size + state.images.reduce((total, image) => total + image.size, 0) > 20 * 1024 * 1024) { showError('Attach up to 10 images, 20 MB total.'); continue; }
    const entry = { name: file.name, size: file.size, url: null };
    state.images.push(entry); renderImages(); updateBusy();
    const reader = new FileReader();
    reader.onload = () => { if (state.images.includes(entry)) { entry.url = reader.result; renderImages(); updateBusy(); } };
    reader.onerror = () => { if (state.images.includes(entry)) { state.images = state.images.filter(image => image !== entry); renderImages(); updateBusy(); showError(`Could not read ${file.name}.`); } };
    reader.readAsDataURL(file);
  }
}

function hideSlash() {
  $('slash-menu').hidden = true; $('prompt').setAttribute('aria-expanded', 'false'); $('prompt').removeAttribute('aria-activedescendant');
  slash.dismissed = $('prompt').value; slash.skillOnly = false;
}
function skillQuery(thread = state.thread) {
  const cwd = thread?.cwd || $('workspace').value.trim();
  return { cwds: [cwd], ...(thread && threadProvider(thread) === 'zcode' ? { threadId: thread.id } : {}) };
}
async function loadSkills(force = false) {
  if (!state.connected || !supports('skills/list')) return;
  const query = skillQuery();
  const scope = query.threadId || query.cwds[0];
  if (!force && slash.cwd === scope) return;
  const generation = ++slash.generation;
  const options = state.options;
  slash.cwd = scope; slash.loading = true; slash.skills = [];
  try {
    const result = await rpc('skills/list', { ...query, forceReload: force });
    if (generation !== slash.generation || options !== state.options) return;
    slash.skills = (result.data || []).flatMap(entry => entry.skills || []).filter(skill => skill.enabled !== false && typeof skill.path === 'string');
  } catch (error) {
    if (generation === slash.generation && options === state.options) { slash.cwd = null; showError(error); }
  } finally {
    if (generation === slash.generation) { slash.loading = false; updateSlash(false); }
  }
}
function updateSlash(fetchSkills = true) {
  const match = $('prompt').value.match(/^\/([\w:.-]*)$/);
  if (!match || slash.dismissed === $('prompt').value) { hideSlash(); return; }
  if (fetchSkills) loadSkills().catch(showError);
  const query = match[1].toLowerCase();
  const commands = slash.skillOnly ? [] : slashCommands.filter(command => command.name.includes(query));
  const skills = slash.skills.filter(skill => skill.name.toLowerCase().includes(query)).map(skill => {
    const ambiguous = selectedProvider() === 'zcode' && slash.skills.some(other => other.name === skill.name && other.path !== skill.path);
    const description = skill.interface?.shortDescription || skill.description || 'Use this skill';
    return { name: skill.name, description: ambiguous ? `${skill.path} · ${description}` : description, skill, ambiguous };
  });
  slash.matches = [...commands, ...skills];
  slash.index = Math.max(0, Math.min(slash.index, slash.matches.length - 1));
  const menu = $('slash-menu'); menu.replaceChildren();
  const group = label => { const heading = document.createElement('div'); heading.className = 'slash-heading'; heading.textContent = label; menu.append(heading); };
  for (let index = 0; index < slash.matches.length; index++) {
    if (index === 0 && commands.length) group('Commands');
    if (index === commands.length && skills.length) group('Skills');
    const entry = slash.matches[index];
    const button = document.createElement('button'); button.type = 'button'; button.className = 'slash-option'; button.id = 'slash-option-' + index;
    button.setAttribute('role', 'option'); button.setAttribute('aria-selected', String(index === slash.index));
    const name = document.createElement('strong'); name.textContent = (entry.skill ? '$' : '/') + entry.name;
    const description = document.createElement('small'); description.textContent = entry.description;
    button.append(name, description);
    button.onmousedown = event => event.preventDefault();
    button.onclick = () => chooseSlash(entry).catch(showError);
    menu.append(button);
  }
  if (!slash.matches.length) {
    const empty = document.createElement('div'); empty.className = 'slash-empty'; empty.textContent = slash.loading ? 'Loading skills…' : 'No matching commands or skills'; menu.append(empty);
  }
  menu.hidden = false; $('prompt').setAttribute('aria-expanded', 'true');
  if (slash.matches.length) $('prompt').setAttribute('aria-activedescendant', 'slash-option-' + slash.index);
  else $('prompt').removeAttribute('aria-activedescendant');
}
async function chooseSlash(entry) {
  if (!entry) return;
  if (entry.skill) {
    const prompt = $('prompt');
    const mention = '$' + entry.name;
    prompt.value = (entry.ambiguous ? `[${mention}](<${entry.skill.path.replace(/([\\>])/g, '\\$1')}>)` : mention) + ' ';
    hideSlash(); scheduleComposerDraft(); prompt.focus(); return;
  }
  await executeSlash('/' + entry.name);
}
const promptUnreadHoldMs = 500;
let promptUnreadTimer;
function cancelPromptUnreadHold() {
  clearTimeout(promptUnreadTimer);
  promptUnreadTimer = undefined;
}
function promptUnreadKeydown(event) {
  const prompt = $('prompt');
  if (event.key !== 'u' || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !state.thread || prompt.readOnly) {
    cancelPromptUnreadHold();
    return;
  }
  if (event.repeat) {
    if (promptUnreadTimer !== undefined) event.preventDefault();
    return;
  }
  cancelPromptUnreadHold();
  const { value, selectionStart, selectionEnd, selectionDirection } = prompt;
  const selection = state.selection;
  promptUnreadTimer = setTimeout(() => {
    if (state.selection !== selection || document.activeElement !== prompt || prompt.disabled || prompt.readOnly || document.querySelector('dialog[open]')
      || prompt.selectionStart !== selectionStart + 1 || prompt.selectionEnd !== selectionStart + 1
      || prompt.value !== value.slice(0, selectionStart) + 'u' + value.slice(selectionEnd)) return;
    prompt.setRangeText(value.slice(selectionStart, selectionEnd), selectionStart, selectionStart + 1);
    prompt.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
    markUnread(state.thread);
  }, promptUnreadHoldMs);
}
function promptKeydown(event) {
  promptUnreadKeydown(event);
  if (event.isComposing) return;
  if (!$('slash-menu').hidden) {
    if (event.key === 'Escape') { event.preventDefault(); hideSlash(); slash.skillOnly = false; return; }
    if (['ArrowDown', 'ArrowUp'].includes(event.key) && slash.matches.length) {
      event.preventDefault(); slash.index = (slash.index + (event.key === 'ArrowDown' ? 1 : -1) + slash.matches.length) % slash.matches.length;
      updateSlash(false); document.getElementById('slash-option-' + slash.index)?.scrollIntoView({ block: 'nearest' }); return;
    }
    if (((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') && slash.matches.length) { event.preventDefault(); chooseSlash(slash.matches[slash.index]).catch(showError); return; }
  }
  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send(); }
}
function selectControl(id, value = '') {
  const control = $(id);
  if (control.disabled) throw new Error('Change this setting after the current turn finishes.');
  if (value) {
    const option = [...control.options].find(option => option.value === value || option.textContent.toLowerCase() === value.toLowerCase());
    if (!option) throw new Error('Choose one of the available options.');
    control.value = option.value; control.dispatchEvent(new Event('change', { bubbles: true })); return;
  }
  control.focus();
  try { control.showPicker(); } catch {}
}
function skillInputs(text, existing = [], cwd = state.thread?.cwd || $('workspace').value.trim(), retained = []) {
  const zcode = selectedProvider() === 'zcode';
  const scope = zcode && state.thread?.cwd === cwd ? state.thread.id : cwd;
  const available = slash.cwd === scope ? slash.skills : [];
  const selected = new Set(zcode ? retained.map(skill => skill.name) : []);
  return matchingSkillInputs(text, [...retained, ...[...existing, ...available].filter(skill => !selected.has(skill.name))]);
}
function matchingSkillInputs(text, candidates) {
  const tokens = new Set(text.split(/\s+/));
  return [...new Map(candidates.map(skill => [skill.path, skill])).values()].filter(skill => tokens.has('$' + skill.name)).map(skill => ({ type: 'skill', name: skill.name, path: skill.path }));
}
function collaborationParams(message) {
  const provider = threadProvider(message.thread);
  const catalog = modes.catalog.filter(entry => (entry.provider || 'codex') === provider);
  const preset = catalog.find(entry => entry.mode === message.mode);
  if (!preset && message.mode === 'plan') throw new Error(`Plan mode is unavailable for ${agentName(provider)}.`);
  if (!catalog.length) return {};
  const defaultModel = defaultModelFor(provider);
  const chosen = message.model && message.model !== defaultModel ? message.model : message.thread.model;
  const model = chosen && chosen !== defaultModel ? chosen : composerReasoningModel(provider, defaultModel)?.model;
  if (!preset || !model) throw new Error('Select a model before using Plan mode.');
  const catalogModel = composerReasoningModel(provider, model);
  const effort = [message.effort, preset.reasoning_effort].find(effort => effort && (
    modelSupportsEffort(catalogModel, effort) || !catalogModel?.supportedReasoningEfforts && effort === message.effort
  )) ?? null;
  return { collaborationMode: { mode: message.mode, settings: { model, reasoning_effort: effort, developer_instructions: null } } };
}
function showCommandInfo(title, text) {
  $('command-title').textContent = title; $('command-info').textContent = text;
  if (!$('command-dialog').open) $('command-dialog').showModal();
}
async function executeSlash(value) {
  if (composerSending() || state.commandBusy || state.loading) return;
  const match = value.match(/^\/([a-z-]+)(?:\s+([\s\S]*))?$/i);
  if (!match) { slash.dismissed = null; updateSlash(); return; }
  const command = match[1].toLowerCase(); const args = match[2]?.trim() || '';
  if (!slashCommands.some(entry => entry.name === command)) { showError('Unknown command. Type / to see available commands.'); return; }
  state.commandBusy = true; hideSlash(); $('prompt').value = ''; updateBusy();
  try {
    if (command === 'new') { resetThread(); $('prompt').value = args; }
    else if (command === 'model') selectControl('model', args);
    else if (command === 'reasoning') selectControl('effort', args);
    else if (command === 'permissions') selectControl('permissions', ({ full: 'danger-full-access', workspace: 'workspace-write', read: 'read-only' })[args] || args);
    else if (command === 'project') await openProjectPicker();
    else if (command === 'rename') {
      if (!state.thread) throw new Error('Open a conversation to rename it.');
      state.contextThread = state.thread; openRename();
    } else if (command === 'status') {
      const status = `Machine: ${isLocal() ? 'This machine' : state.options.host}\nProject: ${state.thread?.cwd || $('workspace').value}\nModel: ${$('model').selectedOptions[0]?.textContent}\nReasoning: ${$('effort').selectedOptions[0]?.textContent}\nAccess: ${$('permissions').selectedOptions[0]?.textContent}\nMode: ${modes.plan ? 'Plan' : 'Default'}\nConversation: ${state.thread?.id || 'New conversation'}\nQueued: ${state.queues.get(queueKey(state.thread?.id))?.messages.length || 0}`;
      if (state.connected && selectedProvider() === 'zcode' && supports('account/read')) {
        const { account } = await rpc('account/read', { model: $('model').value }).catch(() => ({}));
        showCommandInfo('Conversation status', `${status}\nAccount: ${account?.email || account?.name || account?.provider || 'Unavailable'}`);
      } else showCommandInfo('Conversation status', status);
    } else if (command === 'skills') {
      await loadSkills(true);
      restoreComposerReasoning();
      slash.skillOnly = true; slash.dismissed = null; $('prompt').value = '/'; updateSlash(false);
    } else if (command === 'plan') {
      if (!state.connected) throw new Error(`Connect to ${agentName()} first.`);
      if (!modes.catalog.length) modes.catalog = (await rpc('collaborationMode/list')).data;
      if (!modes.catalog.some(entry => (!entry.provider || entry.provider === selectedProvider()) && entry.mode === 'plan')) throw new Error('Plan mode is unavailable on this machine.');
      modes.plan = args === 'off' ? false : args ? true : !modes.plan;
      if (state.thread) modes.threads.set(state.thread.id, modes.plan);
      if (args && !['on', 'off'].includes(args)) { $('prompt').value = args; return send(null, false, {}); }
    } else if (command === 'compact') {
      if (!state.thread) throw new Error('Open a conversation to compact it.');
      await ensureWritable(state.thread.id);
      if (state.active.has(state.thread.id)) throw new Error('Finish or stop the running turn before compacting.');
      await rpc('thread/compact/start', { threadId: state.thread.id });
    } else if (command === 'review') {
      if (state.images.length) throw new Error('Remove attachments before starting a review.');
      if (args) throw new Error('Use /review without arguments to review uncommitted changes.');
      if (state.active.has(state.thread?.id)) throw new Error('Finish or stop the running turn before starting a review.');
      if (!supports('review/start')) throw new Error(`Read-only review is unavailable for ${agentName()}.`);
      $('prompt').value = 'Review uncommitted changes'; return send(null, false, { review: true });
    } else if (command === 'init') {
      $('prompt').value = 'Inspect this project and create an AGENTS.md with concise guidance for coding agents. Preserve any useful existing instructions.'; return send(null, false, {});
    } else if (command === 'mcp') {
      const servers = []; let cursor = null;
      const scope = state.thread ? { threadId: state.thread.id } : selectedProvider() === 'zcode' ? { cwd: $('workspace').value.trim() } : {};
      do { const result = await rpc('mcpServerStatus/list', { cursor, limit: 100, detail: 'toolsAndAuthOnly', ...scope }); servers.push(...result.data); cursor = result.nextCursor; } while (cursor);
      showCommandInfo('MCP servers', servers.map(server => `${server.name} · ${server.status ?? server.authStatus}\n${server.toolCount ?? Object.keys(server.tools || {}).length} tools`).join('\n\n') || 'No MCP servers configured.');
    }
  } catch (error) { if (!$('prompt').value) $('prompt').value = value; showError(error); }
  finally { state.commandBusy = false; restoreComposerReasoning(); updateBusy(); }
}
function editQueuedMessage(queue, message) {
  if (state.dispatching.has(queue.key) || queue.saving || queue.editing || queue.steering || queueLocked(queue)) return;
  if (!message.draftId) { message.draftId = crypto.randomUUID(); api.saveQueue({ key: queue.key, machine: queue.machine, thread: queue.thread, messages: queue.messages, paused: queue.paused }).catch(showError); }
  const draftTarget = editorTarget('edit-queue', queue.thread, message.draftId);
  state.queueEdit = { queue, message, draftTarget }; queue.editing = true;
  $('queued-text').value = editorText(draftTarget, message.text);
  $('queued-attachments').textContent = message.images.length ? message.images.map(image => image.name).join(', ') : '';
  $('edit-queue-dialog').showModal(); $('queued-text').focus();
}
$('edit-queue-form').onsubmit = async event => {
  event.preventDefault();
  const target = state.queueEdit; const text = $('queued-text').value.trim();
  if (!target || target.queue.saving || (!text && !target.message.images.length)) return;
  const expected = editorDrafts.get(editorDraftKey(target.draftTarget))?.expected;
  const previous = { text: target.message.text, input: target.message.input };
  target.message.text = text;
  target.message.input = [...(text ? [{ type: 'text', text, text_elements: [] }] : []), ...target.message.input.filter(part => part.type !== 'text' && part.type !== 'skill'), ...skillInputs(text, [], target.queue.thread.cwd, target.message.input.filter(part => part.type === 'skill'))];
  try { await persistQueue(target.queue); clearDraft(target.draftTarget, expected); target.queue.editing = false; $('edit-queue-dialog').close(); renderQueue(); if (target.queue.machine === accessKey()) await flushQueue(target.queue.thread.id); }
  catch (error) { Object.assign(target.message, previous); showError(error); }
};
$('cancel-queue-edit').onclick = () => { clearDraft(state.queueEdit?.draftTarget); $('edit-queue-dialog').close(); };
$('edit-queue-dialog').oncancel = () => clearDraft(state.queueEdit?.draftTarget);
$('queued-text').oninput = () => saveEditorDraft(state.queueEdit?.draftTarget, $('queued-text').value);
$('edit-queue-dialog').onclose = () => {
  const target = state.queueEdit; state.queueEdit = null;
  if (!target) return;
  const { queue, message } = target;
  queue.editing = false;
  if (queue.machine !== accessKey()) return;
  const reportError = threadErrorHandler(queue.thread.id);
  if (target.recheck) checkRevertedEdits(queue, [message]).catch(reportError);
  flushQueue(queue.thread.id).catch(reportError);
};
$('close-command-dialog').onclick = () => $('command-dialog').close();

function policy(sandbox = $('permissions').value) {
  if (!['read-only', 'workspace-write', 'danger-full-access'].includes(sandbox)) throw new Error('Choose a valid access mode.');
  return { approvalPolicy: sandbox === 'danger-full-access' ? 'never' : 'on-request', sandbox };
}
function renderConversationSyncNotice() {
  const notice = $('conversation-sync-notice');
  const sync = conversationSync.status;
  renderHeaderSync();
  if (!sync || conversationSync.statusOptions !== state.options) { notice.hidden = true; return; }
  const historyError = sync.historyErrors?.find(failure => failure.id === state.thread?.id);
  const queueError = sync.queueErrors?.find(syncBelongsHere);
  const message = sync.error ? 'Sync paused: ' + sync.error : historyError ? 'Local history kept · upload paused: ' + historyError.message : queueError ? 'Sync needs attention: ' + queueError.message : conversationAccess()?.syncPending ? 'History upload pending' : null;
  const activeDraft = !state.thread && sync.conflicts.find(entry => entry.workspace
    && (entry.workspace.itemId ?? null) === (drafts.target?.itemId ?? null) && syncBelongsHere(entry));
  const conflict = activeDraft || sync.conflicts.find(entry => entry.workspace && syncBelongsHere(entry)) || sync.conflicts.find(syncBelongsHere);
  notice.hidden = !message && !conflict;
  const signature = JSON.stringify([message, conflict, queueError?.key, state.thread?.id]);
  if (notice.dataset.signature !== signature) {
    notice.dataset.signature = signature; notice.replaceChildren();
    if (message) { const error = document.createElement('span'); error.textContent = message; notice.append(error); }
    const retryHistory = historyError || queueError?.kind === 'history';
    if (state.thread && (retryHistory ? api.retryHistorySync : queueError && api.retryConversationSync)) {
      const button = document.createElement('button'), thread = state.thread, options = state.options;
      button.type = 'button'; button.className = 'subtle'; button.textContent = 'Retry sync';
      button.onclick = async () => {
        if (state.options !== options || state.thread?.id !== thread.id) return;
        button.disabled = true;
        try { await (retryHistory ? api.retryHistorySync(thread.id) : api.retryConversationSync(queueError.key)); await refreshConversationSync(); }
        catch (error) { showError(error); }
        finally { button.disabled = false; }
      };
      notice.append(button);
    }
    if (conflict?.kind === 'thread' && conflict.titles?.length) {
      const threadId = state.thread.id, machine = accessKey(), choices = document.createElement('div');
      choices.textContent = 'An older app sent a different title. Choose which to keep.';
      notice.append(choices);
      for (const [index, name] of conflict.titles.entries()) {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'subtle';
        button.textContent = (index ? 'Use “' : 'Keep “') + name + '”';
        button.onclick = async () => {
          if (!button.isConnected || machine !== accessKey() || state.thread?.id !== threadId) return;
          for (const option of choices.children) option.disabled = true;
          try {
            const result = await api.resolveSyncConflict(conflict.key, name, conflict.version);
            if (machine === accessKey()) applyName(threadId, result?.name ?? name);
          } catch (error) { if (machine === accessKey() && state.thread?.id === threadId) showError(error); }
          finally { for (const option of choices.children) option.disabled = false; }
          await refreshConversationSync();
        };
        choices.append(button);
      }
    } else if (conflict) {
      const details = document.createElement('details'), summary = document.createElement('summary'), preview = document.createElement('pre');
      summary.textContent = conflict.kind === 'history' ? 'Conversation history changed on both computers' : conflict.kind === 'shortcuts' ? 'Shortcuts changed on both computers' : conflict.kind === 'note' ? 'Note changed on both computers' : 'Draft changed on both computers';
      const cleared = conflict.workspace && conflict.local === null;
      if (conflict.previousWorkspace) summary.textContent = 'Old folder draft before project mapping · ' + (conflict.previousWorkspace.itemId || 'main prompt');
      else if (cleared || conflict.detached) summary.textContent = (cleared ? 'Cleared draft' : 'Unmatched draft') + ' in this folder · ' + (conflict.workspace.itemId || 'main prompt');
      preview.textContent = `This computer:\n${conflict.local || '(empty)'}\n\nOther computer:\n${conflict.remote || '(empty)'}`;
      details.append(summary, preview); notice.append(details);
      const choices = conflict.previousWorkspace ? [['Copy draft texts', 'copy'], ['Discard old conflict', 'discard']]
        : [[cleared ? 'Keep cleared' : 'Keep this version', 'local'], [cleared ? 'Restore draft' : 'Use other version', 'remote']];
      for (const [label, choice] of choices) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'subtle'; button.textContent = label;
        button.onclick = async () => {
          button.disabled = true;
          try {
            const options = state.options, thread = state.thread, target = drafts.target;
            if (conflict.previousWorkspace) {
              if (!button.isConnected || !syncBelongsHere(conflict)) return;
              if (choice === 'copy') { await api.copyText(preview.textContent); button.textContent = 'Copied'; return; }
              if (!window.confirm('Discard the old local sync entry, including any pending attachments? The current draft and shared copy will stay unchanged.')) return;
            }
            if (conflict.workspace && (!syncBelongsHere(conflict) || (drafts.dirty || drafts.autosave) && !saveComposerDraft())) return;
            const result = await api.resolveSyncConflict(conflict.key, choice, conflict.version);
            if ((conflict.detached || cleared && choice === 'remote') && options === state.options && target && target === drafts.target && syncBelongsHere(conflict)
                && !drafts.suspended && !drafts.dirty && !composerSending() && !$('prompt').value && !state.images.length) {
              const restored = { ...target, ...conflict.workspace };
              const draft = api.draft(restored);
              if (draft) { drafts.target = null; activateComposerDraft(false, { target: restored, draft }); updateBusy(); }
            }
            if (thread && result?.reloadedThread === thread.id && options === state.options && state.thread?.id === thread.id) await openThread(thread, true);
            await refreshConversationSync();
          }
          catch (error) { showError(error); await refreshConversationSync(); }
          finally { button.disabled = false; }
        };
        notice.append(button);
      }
    }
  }
  positionSyncPanel();
}
async function refreshSyncedCatalog(sync, previous, pinsChanged) {
  const changed = sync.catalog !== conversationSync.catalog;
  conversationSync.catalog = sync.catalog;
  const details = sync.catalogDetails;
  if (!previous || !details) {
    if (changed) await refreshProjects();
    else if (pinsChanged) await loadThreads();
    return;
  }
  if (previous === details && !pinsChanged) return;
  if (previous.projects !== details.projects) return refreshProjects();
  const before = new Map(previous.groups), after = new Map(details.groups);
  const groups = [...new Set([...before.keys(), ...after.keys()])].filter(id => before.get(id) !== after.get(id));
  if (groups.some(id => id != null && !projects.data.some(project => project.id === id))) return refreshProjects();
  if (!groups.length && !pinsChanged) return;
  if (!pinsChanged && refreshProjectGroups(groups)) return;
  if (pendingThreadSearch?.query === threadListQuery($('search').value.trim() || null)) pendingThreadSearch.needsRefresh = true;
  await loadThreads();
}
async function refreshConversationSync() {
  if (!api.conversationSync || !state.options) return;
  if (conversationSync.refreshing) { conversationSync.again = true; return; }
  conversationSync.refreshing = true;
  try {
    do {
      conversationSync.again = false;
      const options = state.options, snapshot = drafts.snapshot, target = drafts.target, editors = new Map(editorDrafts);
      const markerMachine = accessKey(), markers = preferences.conversationStates[markerMachine], shortcuts = preferences.shortcuts;
      const previousStatus = conversationSync.statusOptions === options ? conversationSync.status : null;
      const nameVersion = titleVersion;
      const [saved, pins, response] = await Promise.all([api.preferences(), api.pins(), api.conversationSync(previousStatus?.statusVersion)]);
      if (options !== state.options) continue;
      let sync = response;
      if (response.baseVersion != null) sync = response.baseVersion === previousStatus?.statusVersion ? { ...previousStatus, ...response } : await api.conversationSync();
      if (options !== state.options) continue;
      if (sync.manualTitles && sync.manualTitles !== previousStatus?.manualTitles) {
        if (nameVersion !== titleVersion) { conversationSync.again = true; continue; }
        const changed = new Map(sync.manualTitles.filter(([id, name]) => typeof name === 'string' && name.trim() && state.names.get(id) !== name));
        if (changed.size) applyNames(changed);
      }
      const previousArchives = new Set(preferences.archivedThreads?.[markerMachine]);
      const newArchives = new Set(saved.archivedThreads?.[markerMachine]?.filter(id => !previousArchives.has(id)));
      preferences.archivedThreads = saved.archivedThreads;
      if (newArchives.size) removeArchivedSidebarRows(newArchives);
      const draftsChanged = sync.draftRevision == null || (conversationSync.status?.draftRevision ?? 0) !== sync.draftRevision;
      const wasReadOnly = conversationReadOnly();
      const previousCatalog = conversationSync.statusOptions === options ? conversationSync.status?.catalogDetails : null;
      conversationSync.status = sync; conversationSync.statusOptions = options;
      const pathsChanged = conversationSync.paths !== sync.paths && JSON.stringify(conversationSync.paths) !== JSON.stringify(sync.paths || {});
      conversationSync.paths = sync.paths || {}; conversationSync.pathsMachine = accessKey();
      if (pathsChanged) for (const turnId of new Set([...state.items.values()].filter(record => record.item.type === 'fileChange').map(record => record.turnId))) renderFileSummary(turnId);
      const previousAccess = state.thread && conversationSync.ownership.get(state.thread.id);
      conversationSync.historyEnabled = Boolean(sync.historyEnabled);
      if (!previousStatus || previousStatus.ownership !== sync.ownership) conversationSync.ownership = new Map((sync.ownership || []).map(access => [access.id, access]));
      const access = conversationAccess();
      if (previousAccess?.waiting && access?.owned && !access.requested && !state.loading && !state.sending && !state.active.has(state.thread?.id)) await openThread(state.thread, true, true);
      if (options !== state.options) continue;
      updateSendButton();
      if (wasReadOnly !== conversationReadOnly()) updateMessageEdits();
      refreshEditorDrafts(editors);
      const latestMarkers = preferences.conversationStates[markerMachine];
      preferences.conversationStates = saved.conversationStates || {};
      if (latestMarkers !== markers) {
        preferences.conversationStates = { ...preferences.conversationStates, [markerMachine]: latestMarkers };
        conversationSync.again = true;
      }
      const changedRows = new Set();
      const collectChanges = (before = [], after = []) => {
        const previous = new Set(before), current = new Set(after);
        for (const id of previous) if (!current.has(id)) changedRows.add(id);
        for (const id of current) if (!previous.has(id)) changedRows.add(id);
      };
      const nextMarkers = preferences.conversationStates[markerMachine];
      if (JSON.stringify(latestMarkers) !== JSON.stringify(nextMarkers) || !nextMarkers) {
        collectChanges(latestMarkers?.unread, nextMarkers?.unread);
        const previous = latestMarkers?.completions || {}, current = nextMarkers?.completions || {};
        for (const id of new Set([...Object.keys(previous), ...Object.keys(current)])) if (previous[id] !== current[id]) changedRows.add(id);
        restoreUnread();
      }
      const oldPins = currentMessagePins();
      preferences.messagePins = saved.messagePins || {};
      if (JSON.stringify(oldPins) !== JSON.stringify(currentMessagePins())) renderMessagePins();
      collectChanges(preferences.finishedThreads?.[markerMachine], saved.finishedThreads?.[markerMachine]);
      preferences.finishedThreads = saved.finishedThreads || {};
      const selectedId = state.thread?.id;
      const previousNote = preferences.conversationNotes?.[markerMachine]?.[selectedId];
      preferences.conversationNotes = saved.conversationNotes || {};
      if (previousNote !== preferences.conversationNotes[markerMachine]?.[selectedId]) renderConversationNote();
      if (preferences.shortcuts !== shortcuts) conversationSync.again = true;
      else {
        preferences.shortcutRevision = saved.shortcutRevision;
        if (JSON.stringify(shortcuts) !== JSON.stringify(saved.shortcuts)) {
          preferences.shortcuts = saved.shortcuts; renderShortcuts();
        }
        renderShortcutSaveStatus(saved.shortcutMoveQueued);
      }
      const pinsChanged = pins.length !== state.pinnedIds.size || pins.some(id => !state.pinnedIds.has(id));
      if (pinsChanged) {
        state.pinnedIds = new Set(pins);
        for (const id of state.pinnedThreads.keys()) if (!state.pinnedIds.has(id)) state.pinnedThreads.delete(id);
        for (const thread of state.threads) if (state.pinnedIds.has(thread.id)) state.pinnedThreads.set(thread.id, thread);
      }
      if (pinsChanged || newArchives.size) renderThreads();
      else if (changedRows.size) renderThreadIndicators(changedRows);
      if (draftsChanged) refreshDraftIndicators(true);
      renderConversationSyncNotice();
      if ((sync.draftRevision == null || drafts.syncedRevision !== sync.draftRevision) && !state.loading && !composerSending() && !drafts.suspended && !drafts.dirty && !drafts.nextTarget && target && target === drafts.target && snapshot === drafts.snapshot) {
        const value = readComposerDraft(target);
        drafts.syncedRevision = sync.draftRevision;
        const expected = drafts.expected;
        const reasoningChanged = !target.threadId && (
          (value?.model ?? null) !== expected?.model || savedDraftEffort(value) !== savedDraftEffort(expected)
        );
        const scheduleChanged = (value?.hours ?? 0) !== (expected?.hours ?? 0) || (value?.repeatHours ?? 0) !== (expected?.repeatHours ?? 0);
        if (scheduleChanged || reasoningChanged || (value?.text || '') !== $('prompt').value || JSON.stringify(value?.images || []) !== JSON.stringify(state.images)) {
          drafts.target = null; activateComposerDraft(); updateBusy();
        }
      }
      if (state.connected && !state.connecting) await refreshSyncedCatalog(sync, previousCatalog, pinsChanged || newArchives.size > 0);
    } while (conversationSync.again);
  } finally { conversationSync.refreshing = false; }
}
async function refreshSchedules() {
  if (!api.scheduledTasks) return;
  const generation = ++schedules.generation;
  const tasks = await api.scheduledTasks();
  if (tasks === null || generation !== schedules.generation) return;
  if (JSON.stringify(tasks) === JSON.stringify(schedules.tasks)) return;
  schedules.tasks = tasks; renderSchedules(); renderThreadIndicators();
}
function scheduledFor(threadId) {
  return schedules.tasks.filter(task => (task.machine || 'access:local') === accessKey() && task.threadId === threadId && (['pending', 'claimed', 'sending', 'unconfirmed'].includes(task.status) || task.needsReview)).sort((a, b) => a.runAt.localeCompare(b.runAt));
}
async function openScheduledEdit(task) {
  if (task.status !== 'pending' || schedules.editing || !state.connected || task.threadId !== state.thread?.id) return;
  const target = { task, options: state.options, selection: state.selection };
  let opened = false;
  schedules.editing = target;
  try {
    target.lock = await api.editLock(task.threadId);
    const saved = await api.scheduledTask(task.id, target.lock);
    if (schedules.editing !== target || state.options !== target.options || state.selection !== target.selection) return;
    target.task = saved;
    target.draftTarget = editorTarget('edit-schedule', state.thread, task.id);
    const draft = api.draft?.(target.draftTarget);
    const date = new Date(saved.runAt);
    const pad = value => String(value).padStart(2, '0');
    target.time = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
    $('scheduled-text').value = editorText(target.draftTarget, saved.message?.text ?? saved.prompt);
    $('scheduled-time').value = draft?.runAt ?? target.time;
    $('scheduled-repeat-label').hidden = $('scheduled-repeat').hidden = !canRepeat();
    $('scheduled-repeat').value = String(draft?.repeatHours ?? saved.repeatHours ?? 0);
    for (const id of ['scheduled-text', 'scheduled-time', 'scheduled-repeat', 'save-schedule-edit', 'cancel-schedule-edit']) $(id).disabled = false;
    const images = saved.message?.images || [];
    $('scheduled-attachments').textContent = images.length ? `${images.map(image => image.name).join(', ')} will be kept.` : '';
    $('edit-schedule-error').hidden = true;
    const dialog = $('edit-schedule-dialog');
    dialog.onclose = () => { if (schedules.editing === target && !dialog.open) closeScheduledEditor(); };
    dialog.showModal(); opened = true; $('scheduled-text').focus();
  } catch (error) { showError(error); }
  finally {
    if (!opened) {
      if (schedules.editing === target) schedules.editing = null;
      if (target.lock) await api.editLock(task.threadId, target.lock).catch(showError);
    }
  }
}
function saveScheduledDraft() {
  const target = schedules.editing;
  if (!target?.draftTarget || !api.saveDraft) return;
  return saveEditorDraft(target.draftTarget, $('scheduled-text').value, { runAt: $('scheduled-time').value, repeatHours: Number($('scheduled-repeat').value) });
}
$('scheduled-text').oninput = saveScheduledDraft;
$('scheduled-time').oninput = saveScheduledDraft;
$('scheduled-repeat').onchange = saveScheduledDraft;
$('edit-schedule-form').onsubmit = async event => {
  event.preventDefault();
  const target = schedules.editing;
  if (!target || target.saving || state.options !== target.options || state.selection !== target.selection) return;
  const expected = editorDrafts.get(editorDraftKey(target.draftTarget))?.expected;
  target.saving = true;
  for (const id of ['scheduled-text', 'scheduled-time', 'scheduled-repeat', 'save-schedule-edit', 'cancel-schedule-edit']) $(id).disabled = true;
  try {
    const value = $('scheduled-time').value;
    if (!value || !Number.isFinite(new Date(value).getTime())) throw new Error('Choose a send date and time.');
    const text = $('scheduled-text').value.trim();
    const available = promptSkillNames(text).length ? await resolvePromptSkills(text) : [];
    if (schedules.editing !== target || state.options !== target.options || state.selection !== target.selection || !state.connected) return;
    const skills = skillInputs(text, available, target.task.cwd, target.task.message?.input.filter(part => part.type === 'skill'));
    const patch = { text, runAt: value === target.time ? target.task.runAt : new Date(value).toISOString(), skills };
    if (canRepeat()) patch.repeatHours = Number($('scheduled-repeat').value);
    await api.editScheduledTask(target.task.id, patch, target.lock);
    clearDraft(target.draftTarget, expected);
    if (schedules.editing !== target || state.options !== target.options) return;
    closeScheduledEditor(); await refreshSchedules();
  } catch (error) { if (schedules.editing === target) { $('edit-schedule-error').textContent = error.message; $('edit-schedule-error').hidden = false; } }
  finally {
    target.saving = false;
    if (!schedules.editing || schedules.editing === target) for (const id of ['scheduled-text', 'scheduled-time', 'scheduled-repeat', 'save-schedule-edit', 'cancel-schedule-edit']) $(id).disabled = false;
  }
};
function closeScheduledEditor() {
  const target = schedules.editing; schedules.editing = null;
  $('edit-schedule-dialog').close();
  if (target?.lock) api.editLock(target.task.threadId, target.lock).catch(showError);
}
$('cancel-schedule-edit').onclick = () => { clearDraft(schedules.editing?.draftTarget); closeScheduledEditor(); };
$('edit-schedule-dialog').oncancel = event => { event.preventDefault(); if (!schedules.editing?.saving) { clearDraft(schedules.editing?.draftTarget); closeScheduledEditor(); } };
function scheduledTimeLabel(runAt, now = Date.now()) {
  const date = new Date(runAt), remaining = date.getTime() - now;
  if (remaining <= 0) return 'Due now';
  if (remaining >= 86400000) return date.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const minutes = Math.floor(remaining / 60000);
  if (!minutes) return '<1m left';
  const hours = Math.floor(minutes / 60), remainder = minutes % 60;
  return `${hours ? hours + 'h' : ''}${hours && remainder ? ' ' : ''}${remainder ? remainder + 'm' : ''} left`;
}
function refreshScheduledTimes() {
  const now = Date.now();
  for (const time of $('scheduled-messages').querySelectorAll('time')) {
    const label = scheduledTimeLabel(time.dateTime, now);
    if (time.textContent !== label) time.textContent = label;
  }
}
let scheduleRows = new Map();
function renderSchedules() {
  const container = $('scheduled-messages');
  const tasks = state.thread ? scheduledFor(state.thread.id) : [];
  container.hidden = !tasks.length;
  const rows = new Map();
  const canSendNow = Boolean(api.sendScheduledTaskNow && (!api.mobile || state.options?.scheduleRunNow === true));
  for (const task of tasks) {
    const previous = scheduleRows.get(task.id);
    const entry = previous && previous.options === state.options ? previous : buildScheduleRow(task.id);
    const { row, label, time, edit, sendNow, cancel, dismiss } = entry;
    const pending = task.status === 'pending';
    if (entry.task !== task) {
      const cadence = repeatLabels.get(task.repeatHours);
      sendNow.title = cadence ? 'Send once now and keep the regular schedule' : '';
      cancel.title = cadence ? 'Cancel all future sends' : 'Cancel scheduled message';
      if (pending && !task.needsReview) {
        time.dateTime = task.runAt;
        time.textContent = scheduledTimeLabel(task.runAt);
        const waiting = task.sharedConflict ? ' · Schedule conflict' : task.sharedTo && !task.sharedImported && !task.shared ? ' · Waiting to sync' : '';
        label.replaceChildren((cadence || 'Scheduled') + ' · ', time, `${waiting} · ${task.prompt}`);
      } else {
        const status = task.status === 'duplicate' ? 'Duplicate schedule held for review' : task.needsReview ? 'Run status unknown; check sending computer' : task.status === 'claimed' ? 'Preparing scheduled message' : task.status === 'sending' ? 'Sending scheduled message' : 'Unconfirmed; check history';
        label.textContent = `${status} · ${task.prompt}`;
      }
      const error = task.sharedConflict || task.error;
      label.title = `${cadence ? cadence + ' · ' : ''}${new Date(task.runAt).toLocaleString()}\n${task.prompt}${error ? '\n' + error : ''}`;
      entry.task = task;
    }
    const controls = [label];
    if (pending) {
      controls.push(edit);
      if (canSendNow && !task.sharedConflict) {
        sendNow.disabled = !state.connected || state.connecting || schedules.sendingNow.has(task.id);
        controls.push(sendNow);
      }
      controls.push(cancel);
    }
    if (task.shared && (task.status === 'unconfirmed' || task.needsReview)) controls.push(dismiss);
    reconcileChildren(row, controls);
    rows.set(task.id, entry);
  }
  scheduleRows = rows;
  reconcileChildren(container, [...rows.values()].map(entry => entry.row));
}
function buildScheduleRow(id) {
  const row = document.createElement('div'); row.className = 'scheduled-message';
  const label = document.createElement('span'); label.className = 'scheduled-copy';
  const time = document.createElement('time');
  const entry = { options: state.options, row, label, time };
  const button = (text, title, onclick) => {
    const control = document.createElement('button');
    control.type = 'button'; control.className = 'subtle'; control.textContent = text; control.onclick = onclick;
    if (title) { control.title = title; control.setAttribute('aria-label', title); }
    return control;
  };
  entry.edit = button('Edit', 'Edit scheduled message', () => openScheduledEdit(entry.task));
  const action = (text, title, run) => {
    const control = button(text, title, async () => {
      if (control.disabled) return;
      control.disabled = true;
      try { await run(id); await refreshSchedules(); }
      catch (error) { showError(error); }
      finally { control.disabled = false; }
    });
    return control;
  };
  entry.cancel = action('×', 'Cancel scheduled message', id => api.cancelScheduledTask(id));
  entry.dismiss = action('Check delivery', '', id => api.dismissScheduledTask(id));
  entry.sendNow = button('Send now', '', async () => {
    if (schedules.sendingNow.has(id)) return;
    const options = state.options;
    schedules.sendingNow.add(id); entry.sendNow.disabled = true;
    try { await api.sendScheduledTaskNow(id, entry.task.repeatHours ? entry.task.completedRuns ?? 0 : undefined); }
    catch (error) { if (state.options === options) showError(error); }
    finally {
      schedules.sendingNow.delete(id);
      if (state.options === options) {
        const tasks = schedules.tasks;
        await refreshSchedules().catch(error => { if (state.options === options) showError(error); });
        if (state.options === options && tasks === schedules.tasks) renderSchedules();
      }
    }
  });
  entry.sendNow.title = 'Send as soon as this conversation is idle';
  return entry;
}
function queueKey(threadId) { return accessKey() + ':' + threadId; }
const queueRowRevealDelay = 150;
const deferredQueueRows = new WeakMap();
// Keep the edit boundary on disk until delivery. A history check authorizes one retry.
const verifiedReverts = new WeakSet();
const needsEditCheck = message => message?.pendingRevert && !verifiedReverts.has(message);
const queuedWorkflowReplies = new WeakMap();
const mobileTurnsAwaitingId = new Map();
function turnBlocksSend(threadId) { return state.active.has(threadId) || mobileTurnsAwaitingId.has(threadId); }
function markQueuePaused(queue, reason, turnId) {
  const failed = reason === 'turn-failed' || reason === 'native-error';
  queue.interruptionPause = (failed || reason === 'turn-interrupted') && (!queue.paused || queue.interruptionPause)
    ? { turnId, failed } : null;
  delete queue.interruptionResume;
  queue.paused = true; queue.retry = null; queue.steering = null; queue.pendingSend?.abort();
}
function beginQueueResume(queue, options) {
  const pause = queue?.interruptionPause;
  if (!pause) return;
  const existing = queue.interruptionResume;
  const resume = existing?.options === options && existing.pause === pause
    ? existing : { options, pause, awaitedTurn: queue.awaitedTurn, commands: new Set() };
  queue.interruptionResume = resume;
  resume.observed = new Set();
  return resume;
}
function confirmQueueResume(queue, resume, turn) {
  if (!resume || queue.interruptionResume !== resume) return;
  const observed = resume.observed;
  resume.observed = null;
  if (turn?.status === 'queued') {
    resume.commands.add(turn.id);
    if (!observed.has(turn.id)) return;
  } else if (!['inProgress', 'completed'].includes(turn?.status)) {
    if (!resume.commands.size) delete queue.interruptionResume;
    return;
  }
  return resumeInterruptedQueue(queue, resume);
}
function resumeInterruptedQueue(queue, resume) {
  if (resume.options !== state.options || !state.connected || state.queues.get(queue.key) !== queue ||
      queue.interruptionResume !== resume || queue.interruptionPause !== resume.pause) return;
  queue.paused = false;
  queue.interruptionPause = null;
  delete queue.interruptionResume;
  if (queue.awaitedTurn === resume.awaitedTurn) delete queue.awaitedTurn;
  return true;
}
function observeInterruptionReplacement(threadId, turn) {
  const queue = state.queues.get(queueKey(threadId)), resume = queue?.interruptionResume;
  if (!resume || resume.options !== state.options) return;
  const id = turn.sourceCommandId || turn.id;
  if (resume.commands.has(id)) {
    if (!resumeInterruptedQueue(queue, resume)) return;
    persistQueue(queue).then(() => {
      if (resume.options === state.options && state.queues.get(queue.key) === queue) return flushQueue(threadId);
    }).catch(threadErrorHandler(threadId));
  } else resume.observed?.add(id);
}
function updateWorkflowActivity() {
  api.workflowActivity?.(workflows.size, state.queues.values());
}
async function persistQueue(queue) {
  queue.saving = (queue.saving || 0) + 1; renderQueue();
  try { await api.saveQueue({ key: queue.key, machine: queue.machine, thread: queue.thread, messages: queue.messages, paused: queue.paused }); }
  catch (error) { trace('queue.save.failed', { machine: queue.machine, threadId: queue.thread.id, queueLength: queue.messages.length, error: error.message }); markQueuePaused(queue); renderQueue(); throw new Error(`Could not save queued messages: ${error.message}`); }
  finally { queue.saving--; updateWorkflowActivity(); renderQueue(); }
}
async function restoreQueues() {
  const saved = await api.queues();
  for (const queue of saved) {
    let changed = false;
    for (const message of queue.messages) if (!message.draftId) { message.draftId = crypto.randomUUID(); changed = true; }
    queue.paused = true;
    if (changed) await api.saveQueue(queue);
    state.queues.set(queue.key, { ...queue, editing: false }); trace('queue.restored', { machine: queue.machine, threadId: queue.thread.id, queueLength: queue.messages.length, paused: true });
  }
}
const stopsQueue = status => status === 'failed' || status === 'interrupted';
async function pauseQueue(queue, reason = 'requested', turnId) {
  if (queue.paused && turnId && queue.interruptionPause?.turnId === turnId && ['turn-interrupted', 'turn-failed', 'native-error'].includes(reason)) return;
  trace('queue.paused', { machine: queue.machine, threadId: queue.thread.id, queueLength: queue.messages.length, reason });
  markQueuePaused(queue, reason, turnId);
  return persistQueue(queue);
}
function pauseQueues(reason = 'reconnect') {
  for (const queue of state.queues.values()) if (queue.machine === accessKey() && queue.messages.length) pauseQueue(queue, reason).catch(threadErrorHandler(queue.thread.id));
}
function pendingQueueRetry(queue) {
  const retry = queue?.retry;
  return retry && retry.options === state.options && queue.messages.includes(retry.message) ? retry : null;
}
async function retryQueue(queue, message = queue.messages[0]) {
  if (needsEditCheck(message)) return;
  if (workflows.get(queue.thread.id)?.queued || !message || message.pendingTurnId || !queue.messages.includes(message) || !queue.paused || pendingQueueRetry(queue) || queue.saving || queue.editing || queue.steering || queueLocked(queue) || state.dispatching.has(queue.key)) return;
  if (queue.machine !== accessKey() || queue.thread.id !== state.thread?.id) return;
  message.access = policy();
  trace('queue.retry', { machine: queue.machine, threadId: queue.thread.id, queueLength: queue.messages.length });
  const retry = { message, options: state.options, ready: false };
  delete queue.interruptionResume;
  queue.retry = retry;
  renderQueue();
  const current = () => pendingQueueRetry(queue) === retry && state.connected && queue.machine === accessKey() && state.queues.get(queue.key) === queue;
  try {
    if (!message.scheduleHours) {
      await ensureWritable(queue.thread.id);
      if (!current()) return;
      await reconcileActiveTurn(queue.thread.id, retry);
    }
    if (!current()) return;
    retry.ready = true;
    renderQueue();
    await flushQueue(queue.thread.id);
  } finally {
    if (!retry.ready && queue.retry === retry) { queue.retry = null; renderQueue(); }
  }
}
function canSteerTurn(thread) {
  return supports('turn/steer', threadProvider(thread)) && state.owned.has(thread.id) && state.active.has(thread.id) && !isPeerTurn(thread.id);
}
async function steerQueuedMessage(queue, message) {
  if (message.workflowShortcut || message.pendingRevert) return;
  const threadId = queue.thread.id, options = state.options;
  const turnId = state.active.get(threadId), provider = threadProvider(queue.thread);
  if (message.review || message.scheduleHours || !canSteerTurn(queue.thread) || !state.connected || queue.machine !== accessKey() || state.queues.get(queue.key) !== queue || !queue.messages.includes(message) || state.dispatching.has(queue.key) || queue.saving || queue.editing || queue.steering || queueLocked(queue)) return;
  const followsCurrentTurn = provider === 'zcode';
  const steering = { message, options, turnId, followsCurrentTurn, ready: followsCurrentTurn, completed: false, delivery: null, flushPending: false };
  queue.steering = steering;
  renderQueue();
  if (followsCurrentTurn) return flushQueue(threadId);
  const current = () => state.options === options && queue.steering === steering && state.queues.get(queue.key) === queue;
  try { await reconcileActiveTurn(threadId); }
  catch (error) {
    if (!current()) return;
    if (!steering.completed) {
      await pauseQueue(queue, 'steer-unconfirmed');
      throw new Error(`Could not check the running turn: ${error.message}. The message is still queued.`);
    }
  }
  if (!current()) return;
  steering.ready = true;
  await flushQueue(threadId);
}
let queueRows = new Map(), nativeQueueView;
function renderQueue() {
  const queue = state.queues.get(queueKey(state.thread?.id));
  const native = state.nativeQueues.get(state.thread?.id);
  const workflowButtons = $('shortcut-buttons').querySelectorAll('[data-mode="workflow"]');
  if (workflowButtons.length) {
    const disabled = shortcutUnavailable({ mode: 'workflow' });
    for (const button of workflowButtons) button.disabled = disabled;
  }
  if (queueDrag.source) {
    if (queueDrag.source.queue === queue && queueDrag.source.options === state.options && queueDrag.source.selection === state.selection) return;
    clearQueueDrag(); return;
  }
  const runningWorkflow = workflows.get(state.thread?.id)?.queued;
  const messages = queue?.messages.filter(message => message !== runningWorkflow && !message.pendingTurnId && message !== composerSend()?.message && (queue.paused || !deferredQueueRows.has(message))) || [];
  const container = $('queued-messages');
  const hidden = !messages.length && !native?.items.length;
  if (container.hidden !== hidden) container.hidden = hidden;
  const retry = pendingQueueRetry(queue);
  const rows = new Map();
  const children = [];
  const locked = Boolean(queue && (state.dispatching.has(queue.key) || queue.saving || queue.editing || queue.steering || queueLocked(queue) || state.loading && queue.messages.some(message => message.pendingRevert)));
  const canSteer = queue && canSteerTurn(queue.thread);
  for (const message of messages) {
    const previous = queueRows.get(message);
    const entry = previous?.queue === queue ? previous : buildQueueRow(queue, message);
    const { row, handle, label, edit, retry: retryButton, steer, remove } = entry;
    const retrying = retry?.message === message;
    const cadence = repeatLabels.get(message.repeatHours);
    const text = (needsEditCheck(message) ? 'Check history · ' : queue.paused && !retrying ? 'Waiting · ' : 'Queued · ') + (cadence ? cadence + ' · ' : '') + (message.workflowShortcut ? '↻ ' + message.workflowShortcut.label : message.text || `${message.images.length} image(s)`);
    if (label.textContent !== text) label.textContent = text;
    const handleDisabled = Boolean(messages.length < 2 || state.loading || locked);
    if (handle.disabled !== handleDisabled) handle.disabled = handleDisabled;
    if (handle.draggable === handleDisabled) handle.draggable = !handleDisabled;
    if (!message.workflowShortcut && label.disabled !== locked) label.disabled = locked;
    const disabled = Boolean(locked || !state.connected);
    for (const button of [edit, steer, remove]) if (button.disabled !== disabled) button.disabled = disabled;
    const retryDisabled = disabled || Boolean(retry || runningWorkflow || needsEditCheck(message));
    if (retryButton.disabled !== retryDisabled) retryButton.disabled = retryDisabled;
    const controls = [handle, label];
    if (!message.workflowShortcut) controls.push(edit);
    if (queue.paused && !retrying) controls.push(retryButton);
    if (!message.workflowShortcut && !message.review && !message.scheduleHours && !message.pendingRevert && canSteer) controls.push(steer);
    controls.push(remove);
    reconcileChildren(row, controls);
    children.push(row); rows.set(message, entry);
  }
  queueRows = rows;
  if (native?.items.length) {
    const { options, connected, loading } = state;
    const threadId = state.thread.id;
    const name = agentName(), canResume = supports('queue/resume'), canDelete = supports('queue/delete'), canSendNow = supports('queue/sendNow');
    const previous = nativeQueueView;
    const signature = JSON.stringify([threadId, name, connected, loading, canResume, canDelete, canSendNow, native]);
    if (previous?.native !== native || previous.options !== options || previous.signature !== signature) {
      nativeQueueView = { native, options, signature, rows: buildNativeQueueRows(native, threadId, options, name, canResume, canDelete, canSendNow) };
    }
    if (messages[0]?.workflowShortcut) children.unshift(...nativeQueueView.rows);
    else children.push(...nativeQueueView.rows);
  } else nativeQueueView = null;
  if (reconcileChildren(container, children) && state.thread && !state.loading) scrollToBottom();
}
function buildQueueRow(queue, message) {
  const row = document.createElement('div'); row.className = 'queued-message';
  const handle = document.createElement('button'); handle.type = 'button'; handle.className = 'queue-drag-handle';
  handle.title = 'Drag to reorder queued message'; handle.setAttribute('aria-label', handle.title);
  handle.innerHTML = '<svg width="12" height="16" viewBox="0 0 12 16" fill="currentColor" aria-hidden="true"><circle cx="4" cy="4" r="1"/><circle cx="8" cy="4" r="1"/><circle cx="4" cy="8" r="1"/><circle cx="8" cy="8" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="8" cy="12" r="1"/></svg>';
  handle.ondragstart = event => {
    if (handle.disabled || !event.dataTransfer || queueLocked(queue) || state.queues.get(queue.key) !== queue) { event.preventDefault(); return; }
    clearThreadDrag(); clearProjectDrag();
    queueDrag.source = { queue, message, options: state.options, selection: state.selection, token: crypto.randomUUID() };
    queue.dragging = true;
    event.dataTransfer.setData(queueDrag.type, queueDrag.source.token); event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setDragImage(row, 12, row.getBoundingClientRect().height / 2);
    row.classList.add('queue-dragging'); updateBusy();
  };
  handle.ondragend = () => clearQueueDrag();
  bindQueueDrop(row, queue, message); row.append(handle);
  const label = document.createElement(message.workflowShortcut ? 'span' : 'button');
  label.className = 'queued-copy';
  if (message.workflowShortcut) label.title = message.workflowShortcut.prompt;
  else {
    label.type = 'button'; label.title = 'Edit queued message';
    label.onclick = () => editQueuedMessage(queue, message);
  }
  const action = (text, run) => {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'subtle'; button.textContent = text;
    button.onclick = () => { if (!button.disabled && !queue.steering && !queueLocked(queue)) return run().catch(showError); };
    return button;
  };
  const edit = action('Edit', async () => editQueuedMessage(queue, message));
  const retry = action(message.scheduleHours ? 'Retry schedule' : 'Retry', async () => retryQueue(queue, message));
  const steer = action('Steer', () => steerQueuedMessage(queue, message));
  const remove = action('×', async () => {
    await removeQueuedMessage(queue, message);
    if (queue.machine === accessKey()) await flushQueue(queue.thread.id);
  });
  remove.setAttribute('aria-label', 'Remove queued message');
  return { queue, row, handle, label, edit, retry, steer, remove };
}
async function removeQueuedMessage(queue, message) {
  const previous = queue.messages;
  queue.messages = queue.messages.filter(entry => entry !== message);
  try { await persistQueue(queue); } catch (error) { queue.messages = previous; throw error; } finally { renderQueue(); }
}
function buildNativeQueueRows(native, threadId, options, name, canResume, canDelete, canSendNow) {
  return native.items.map((item, index) => {
    const row = document.createElement('div'); row.className = 'queued-message native-queued-message';
    const label = document.createElement('span');
    label.textContent = `${native.autoDrain ? 'Queued' : 'Paused'} in ${name} · ${item.text || (item.attachments?.length ? `${item.attachments.length} attachment(s)` : item.kind === 'compact' ? 'Compact context' : 'Queued message')}`;
    row.append(label);
    const action = (text, method, enabled, params) => {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'subtle'; button.textContent = text;
      button.disabled = !state.connected || state.loading || !enabled || Boolean(item.editLock);
      button.onclick = async () => {
        if (options !== state.options || state.thread?.id !== threadId || state.nativeQueues.get(threadId) !== native || button.disabled) return;
        button.disabled = true;
        try { await rpc(method, { threadId, ...params }); }
        catch (error) { if (options === state.options) showError(error, { threadId }); }
        finally {
          if (options === state.options && state.thread?.id === threadId && button.isConnected) button.disabled = false;
        }
      };
      row.append(button);
      return button;
    };
    if (!native.autoDrain && index === 0) action('Resume', 'queue/resume', canResume);
    if (canSendNow) action('Send now', 'queue/sendNow', !item.dispatch || item.dispatch.state === 'queued', { queueItemId: item.queueItemId }).title = 'Send this message now, interrupting any running turn';
    action('×', 'queue/delete', canDelete, { queueItemId: item.queueItemId });
    row.lastChild.setAttribute('aria-label', 'Remove queued message from ' + name);
    return row;
  });
}
function queueLocked(queue) { return Boolean(queue && (queue.dragging || queue.reordering || composerSends.get(queue.key)?.queue === queue)); }
function clearQueueDrag(resume = true) {
  const source = queueDrag.source;
  if (!source) return;
  queueDrag.source = null; source.queue.dragging = false;
  for (const row of $('queued-messages').querySelectorAll('.queue-dragging,.queue-drop-before,.queue-drop-after')) row.classList.remove('queue-dragging', 'queue-drop-before', 'queue-drop-after');
  updateBusy();
  if (resume && source.queue.machine === accessKey()) flushQueue(source.queue.thread.id).catch(threadErrorHandler(source.queue.thread.id));
}
function bindQueueDrop(row, queue, message) {
  const valid = event => {
    const source = queueDrag.source;
    return source && source.queue === queue && source.message !== message && source.options === state.options && source.selection === state.selection && queue.machine === accessKey() && state.queues.get(queue.key) === queue && queue.messages.includes(source.message) && queue.messages.includes(message) && !queue.saving && !queue.editing && !queue.reordering && !state.dispatching.has(queue.key) && event.dataTransfer?.types.includes(queueDrag.type);
  };
  const below = event => event.clientY >= row.getBoundingClientRect().top + row.getBoundingClientRect().height / 2;
  row.ondragover = event => {
    if (!valid(event)) return;
    event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'move';
    for (const item of $('queued-messages').querySelectorAll('.queue-drop-before,.queue-drop-after')) item.classList.remove('queue-drop-before', 'queue-drop-after');
    row.classList.add(below(event) ? 'queue-drop-after' : 'queue-drop-before');
  };
  row.ondragleave = event => { if (!(event.relatedTarget instanceof Node) || !row.contains(event.relatedTarget)) row.classList.remove('queue-drop-before', 'queue-drop-after'); };
  row.ondrop = async event => {
    if (!valid(event) || event.dataTransfer.getData(queueDrag.type) !== queueDrag.source.token) return;
    event.preventDefault(); event.stopPropagation();
    const source = queueDrag.source;
    try { await reorderQueuedMessage(queue, source.message, message, below(event), source.options); }
    catch (error) { if (source.options === state.options) showError(error); }
    finally { if (queueDrag.source === source) clearQueueDrag(); }
  };
}
async function reorderQueuedMessage(queue, source, target, after, options = state.options) {
  if (options !== state.options || state.queues.get(queue.key) !== queue || queue.machine !== accessKey() || queue.reordering || queue.editing || queue.saving || state.dispatching.has(queue.key) || !queue.messages.includes(source) || !queue.messages.includes(target) || source === target) return;
  const previous = queue.messages; const next = previous.filter(message => message !== source);
  next.splice(next.indexOf(target) + (after ? 1 : 0), 0, source);
  if (previous.every((message, index) => next[index] === message)) return;
  queue.reordering = true; clearQueueDrag(false); queue.messages = next;
  try { await persistQueue(queue); }
  catch (error) { queue.messages = previous; throw error; }
  finally { queue.reordering = false; updateBusy(); }
  if (options === state.options) await flushQueue(queue.thread.id);
}
function turnSettings(message) {
  const collaboration = collaborationParams(message);
  const effort = message.effort && (!collaboration.collaborationMode || collaboration.collaborationMode.settings.reasoning_effort === message.effort) ? message.effort : null;
  const speed = message.speed || 'default';
  return {
    threadId: message.thread.id, ...collaboration,
    ...(threadProvider(message.thread) === 'codex' && (message.review || message.legacySpeed
      ? { serviceTier: speed === 'default' ? null : speed } : { serviceTierForTurn: speed })),
    ...(message.model ? { model: message.model } : {}), ...(effort ? { effort } : {}),
    // An order from the open Mac screen goes along with a picture of it.
    ...(message.screen && threadProvider(message.thread) === 'claude' ? { screen: true } : {}),
    approvalPolicy: message.access.approvalPolicy,
    sandboxPolicy: message.access.sandbox === 'workspace-write' ? { type: 'workspaceWrite', writableRoots: [message.thread.cwd], networkAccess: true } : { type: message.access.sandbox === 'read-only' ? 'readOnly' : 'dangerFullAccess' }
  };
}
async function ensureWritable(threadId) {
  if (state.owned.has(threadId)) { state.writerConflicts.delete(queueKey(threadId)); return; }
  if (state.resuming.has(threadId)) return state.resuming.get(threadId);
  const options = state.options;
  const key = queueKey(threadId);
  const pending = (async () => {
    try {
      const result = await rpc('thread/resume', { threadId, excludeTurns: true });
      if (state.options !== options || !state.connected) throw new Error('Connection changed before the conversation was ready.');
      state.owned.add(threadId); state.writerConflicts.delete(key);
      if (result.thread.status?.type !== 'active') { clearActiveForHistory(threadId); activeStarts.delete(threadId); }
      else if (!state.active.has(threadId)) {
        const history = await rpc('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'full' });
        if (state.options === options) {
          const turn = history.data.find(turn => turn.status === 'inProgress');
          if (turn && !state.finished.has(turn.id)) setActiveTurn(threadId, turn);
        }
      }
    } catch (error) {
      if (state.options === options && isWriterConflict(error)) state.writerConflicts.add(key);
      throw error;
    }
  })().finally(() => { if (state.resuming.get(threadId) === pending) state.resuming.delete(threadId); });
  state.resuming.set(threadId, pending);
  return pending;
}

function restartContext(message) {
  if (!isLocal() || api.mobile || message.workflowStep || !message.thread.cwd) return;
  const { model, effort, speed, legacySpeed, mode } = message;
  return { resumeOnQuit: { cwd: message.thread.cwd, sandbox: message.access.sandbox, model, effort, speed, legacySpeed, mode } };
}
const pendingContinuations = new Map();
function resumeInterruptedRuns(runs = []) {
  for (const run of runs) pendingContinuations.set(run.threadId, run);
  if (!state.connected || state.connecting) return;
  for (const [id, run] of pendingContinuations) {
    if (run.checking || run.machine !== accessKey() || !agentMetadata(run.provider)?.connected) continue;
    continueInterruptedRun(run, state.options).catch(threadErrorHandler(id, run.provider));
  }
}
async function continueInterruptedRun(run, options) {
  const { threadId, turnId, machine, provider, continuation } = run;
  const check = run.checking = {};
  const key = queueKey(threadId);
  const current = () => run.checking === check && state.options === options && state.connected && isLocal() && accessKey() === machine &&
    !state.connecting && !turnBlocksSend(threadId) && !state.dispatching.has(key) && !composerSends.has(key) &&
    (!observedTurns.has(key) || observedTurns.get(key) === turnId) &&
    !workflows.has(threadId) && !interactionStatus(threadId) && state.archiving?.threadId !== threadId &&
    state.messageEdit?.thread?.id !== threadId && !state.nativeQueues.get(threadId)?.items.length &&
    savedAccess() === continuation.sandbox;
  let thread;
  try {
    if (!current() || identityProvider(threadId) !== provider || agentMetadata(provider)?.connected === false) return;
    if (provider === 'zcode' && !continuation.sourceCommandId) return;
    const resumed = await rpc('thread/resume', { threadId, excludeTurns: true });
    thread = resumed.thread;
    if (!current() || thread.id !== threadId || thread.cwd !== continuation.cwd || thread.status?.type !== 'idle' ||
        resumed.queuedMessageCount || conversationReadOnly(thread)) return;
    const { latest } = await readLatestTurn(threadId, turnId, current, true, { ...continuation, requirePrompt: true });
    if (!current() || latest?.id !== turnId || latest.statusKnown === false || latest.status !== 'interrupted' || conversationReadOnly(thread)) return;
  } catch (error) {
    if (run.checking !== check) return;
    if (!state.connected || agentMetadata(provider)?.connected === false || /disconnect|connection (?:closed|changed)/i.test(error.message)) {
      delete run.checking;
      return;
    }
    throw error;
  } finally {
    // A disconnect can retry verification, never a send that may have reached the agent.
    if (run.checking === check) {
      delete run.checking;
      pendingContinuations.delete(threadId);
    }
  }
  state.owned.add(threadId);
  const text = 'Continue the task interrupted when the app closed. Check what already finished before repeating any actions.';
  const { model, effort, speed, legacySpeed, mode } = continuation;
  await submitMessage({ thread, machine, model, effort, speed, legacySpeed, mode, access: policy(continuation.sandbox), resuming: true,
    ...(provider === 'claude' && { expectedTurnId: turnId }),
    text, input: [{ type: 'text', text, text_elements: [] }] });
}
async function submitMessage(message, steer = false, repairReasoning = false, signal, mobileEdit) {
  const key = message.machine + ':' + message.thread.id;
  if (state.dispatching.has(key)) throw new Error('A message is already being sent.');
  const turnId = state.active.get(message.thread.id);
  const zcodeSteer = steer && threadProvider(message.thread) === 'zcode';
  if (steer && !zcodeSteer && !turnId) throw new Error('This turn finished. Send the message as a follow-up.');
  if (accessKey() === message.machine) setCompletion(message.thread.id);
  state.dispatching.add(key); updateBusy(message.thread.id);
  trace('message.dispatch', { machine: message.machine, threadId: message.thread.id, turnId, steer, owned: state.owned.has(message.thread.id) });
  const visible = () => accessKey() === message.machine && state.thread?.id === message.thread.id;
  const temporary = 'pending-' + crypto.randomUUID();
  if (visible()) { renderItem({ type: 'userMessage', id: temporary, content: message.input, startedAtMs: Date.now() }); scrollToBottom(); }
  const removeTemporary = () => {
    if (!visible()) return;
    state.items.get(temporary)?.element.remove();
    state.items.delete(temporary);
  };
  let startedTurn;
  try {
    if (!state.owned.has(message.thread.id)) await ensureWritable(message.thread.id);
    if (steer) {
      const result = await rpc('turn/steer', { threadId: message.thread.id, input: message.input, ...(!zcodeSteer && { expectedTurnId: turnId }) }, false, signal);
      if (zcodeSteer) startedTurn = result.turn;
    } else {
      const settings = mobileEdit?.settings ?? turnSettings(message);
      let result;
      if (message.review) {
        const { threadId, serviceTier, ...policySettings } = settings;
        const zcode = threadProvider(message.thread) === 'zcode';
        if (!zcode) await rpc('thread/settings/update', { threadId, ...policySettings }, false, signal);
        result = await rpc('review/start', {
          threadId, target: { type: 'uncommittedChanges' }, delivery: 'inline',
          ...(zcode ? { model: settings.model, effort: settings.effort } : { serviceTierForTurn: serviceTier ?? 'default' })
        }, false, signal);
      } else result = await rpc('turn/start', {
        ...settings, input: message.input,
        ...(message.expectedTurnId && { expectedTurnId: message.expectedTurnId }),
        ...(message.expectedCompletedTurnId && { expectedCompletedTurnId: message.expectedCompletedTurnId }),
        ...((message.workflowStep || message.resuming) && threadProvider(message.thread) === 'zcode' && { workflowStep: true })
      }, repairReasoning, signal, mobileEdit ? { editToken: mobileEdit.token } : restartContext(message));
      startedTurn = result.turn;
    }
    if (startedTurn?.status === 'queued') removeTemporary();
    else if (!steer && !message.review && startedTurn?.id && visible()) {
      const pending = state.items.get(temporary);
      if (pending) {
        const prompt = startedTurn.items?.find(item => item.type === 'userMessage' && item.id);
        if (prompt) adoptPendingPrompt(pending, prompt);
        renderItem(prompt ?? pending.item, false, startedTurn.id);
      }
    }
    if (accessKey() === message.machine && startedTurn?.status === 'inProgress' && !state.finished.has(startedTurn.id)) setActiveTurn(message.thread.id, startedTurn);
    if (accessKey() === message.machine) {
      state.newThreads.delete(message.thread.id);
      if (!message.handoff && !message.resuming && threadProvider(message.thread) !== 'zcode') requestTitle({ ...message.thread, preview: message.text });
    }
    trace('message.accepted', { machine: message.machine, threadId: message.thread.id, steer });
    return startedTurn;
  } catch (error) {
    trace('message.failed', { machine: message.machine, threadId: message.thread.id, steer, error: error.message });
    removeTemporary();
    throw error;
  } finally { state.dispatching.delete(key); updateBusy(message.thread.id); }
}
async function sendQueued(queue, message, steering = null, repairReasoning = false, retry = null) {
  const options = state.options;
  const threadId = queue.thread.id;
  const scheduling = Boolean(message.scheduleHours);
  const reportError = threadErrorHandler(threadId);
  const selected = () => {
    if (steering) return queue.steering === steering && queue.messages.includes(message);
    if (workflows.get(threadId)?.queued || message.workflowShortcut && state.nativeQueues.get(threadId)?.items.length) return false;
    if (queue.steering) return false;
    if (retry) return queue.retry === retry && queue.messages.includes(message);
    return !queue.paused && queue.messages[0] === message;
  };
  const canSteer = () => steering && !isPeerTurn(threadId) && (steering.followsCurrentTurn || state.active.get(threadId) === steering.turnId);
  const ready = () => state.options === options && state.connected && accessKey() === queue.machine && state.queues.get(queue.key) === queue && selected() && !composerSends.has(queue.key) && !state.dispatching.has(queue.key) && !queue.saving && !queueLocked(queue) && !queue.editing && (scheduling || canSteer() || !turnBlocksSend(threadId) && (!steering || steering.completed));
  const deferred = phase => trace('queue.deferred', { machine: queue.machine, threadId: queue.thread.id, phase, connected: state.connected, working: state.active.has(queue.thread.id), paused: queue.paused, queueLength: queue.messages.length });
  if (!ready()) return;
  let attempted = false, sent = false, pendingSend;
  try {
    await persistQueue(queue);
    if (!ready()) { deferred('after-save'); return; }
    if (!scheduling && !state.owned.has(threadId)) await ensureWritable(threadId);
    if (!ready()) { deferred('after-resume'); return; }
    const awaited = !canSteer() && !retry && queue.awaitedTurn;
    let expectedCompletedTurnId = awaited?.completed;
    if (awaited && !expectedCompletedTurnId) {
      // A known turn is included. An early active notification gives only the preceding history boundary.
      const after = typeof awaited === 'object';
      const boundary = after ? awaited.after : awaited;
      const cursors = new Set();
      let cursor, found = false, sawNewer = false;
      while (boundary && !found && !cursors.has(cursor)) {
        const page = await rpc('thread/turns/list', { threadId: queue.thread.id, limit: 50, sortDirection: 'desc', itemsView: 'notLoaded', ...(cursor ? { cursor } : {}) });
        if (!ready() || queue.awaitedTurn !== awaited) return;
        if (!cursor && threadProvider(queue.thread) === 'claude') expectedCompletedTurnId = page.data[0]?.id;
        if (!cursor && page.data[0]?.status === 'inProgress' && !state.finished.has(page.data[0].id)) {
          setActiveTurn(queue.thread.id, page.data[0]); updateBusy(); return;
        }
        for (const turn of page.data) {
          if (after && turn.id === boundary) { found = true; break; }
          if (stopsQueue(turn.status)) { await pauseQueue(queue, 'turn-' + turn.status, turn.id); return; }
          if (turn.statusKnown === false || turn.status !== 'completed' && !(turn.status === 'inProgress' && state.finished.has(turn.id))) {
            await pauseQueue(queue, 'turn-unconfirmed'); return;
          }
          sawNewer = true;
          if (turn.id === boundary) { found = true; break; }
        }
        cursors.add(cursor);
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      if (!found || !sawNewer) { await pauseQueue(queue, 'turn-unconfirmed'); return; }
    }
    if (retry && message.pendingRevert) {
      // A deferred retry must verify the history it is about to append to.
      retry.ready = false;
      while (ready()) {
        const completed = retry.finishedTurn;
        const checked = await checkRevertedEdits(queue, [message], null, { retry }).catch(reportError);
        if (checked === 'deferred') continue;
        if (!checked || needsEditCheck(message) || !selected()) {
          if (queue.retry === retry) queue.retry = null;
          return;
        }
        if (completed === retry.finishedTurn) break;
      }
      retry.ready = true;
      if (!ready()) return;
    }
    attempted = true;
    clearTimeout(deferredQueueRows.get(message));
    if (message.workflowShortcut) {
      if (queue.retry === retry) queue.retry = null;
      if (awaited && queue.awaitedTurn === awaited) delete queue.awaitedTurn;
      return await runWorkflow(message.workflowShortcut, message, expectedCompletedTurnId);
    }
    if (scheduling) {
      state.dispatching.add(queue.key);
      updateBusy();
      await api.scheduleMessage({ ...message, turnSettings: turnSettings(message) }, message.scheduleHours);
    } else {
      if (api.mobile) {
        pendingSend = new AbortController();
        queue.pendingSend = pendingSend;
      }
      const steer = Boolean(canSteer());
      if (steering && !steer) endWorkflow(threadId);
      const previousTurnId = observedTurns.get(queue.key);
      const resume = retry && queue.interruptionPause?.failed && !message.review && !message.recoveredTurnId && beginQueueResume(queue, options);
      // A completion can arrive before we know which turn this queued message started.
      const completedTurns = steer ? null : new Map();
      let turn;
      if (completedTurns) queue.completedTurns = completedTurns;
      verifiedReverts.delete(message);
      try {
        turn = await submitMessage(expectedCompletedTurnId ? { ...message, expectedCompletedTurnId } : message, steer, repairReasoning, pendingSend?.signal);
      } finally {
        if (queue.completedTurns === completedTurns) delete queue.completedTurns;
      }
      const pending = retry && message.recoveredTurnId && unrecordedTurn(turn, retry);
      if (pending) {
        queue.retry = null;
        if (!isTerminalTurn(pending)) {
          message.pendingTurnId = pending.id;
          message.previousTurnId = previousTurnId;
          message.pendingHistoryEpoch = pending.historyEpoch;
          message.pendingCommandId = pending.sourceCommandId;
          const target = { machine: queue.machine, threadId };
          unconfirmedDrafts.set(pendingDraftKey(threadId, pending.id, queue.machine), { target, ...pendingQueueDraft(message) });
        }
        await persistQueue(queue);
        return false;
      }
      confirmQueueResume(queue, resume, turn);
      if (completedTurns?.has(turn?.id) && state.connected && state.options === options) chimeIfFinished(threadId, message, completedTurns.get(turn.id));
    }
    if (awaited && queue.awaitedTurn === awaited) delete queue.awaitedTurn;
    if (queue.retry?.message === message) queue.retry = null;
    queue.messages = queue.messages.filter(entry => entry !== message);
    await persistQueue(queue);
    sent = true;
  } catch (error) {
    if (pendingSend?.signal.aborted && error === pendingSend.signal.reason) return;
    if (api.mobile && (!attempted || error.requestNotSent) && (!state.connected || state.options !== options)) return;
    trace('queue.failed', { machine: queue.machine, threadId: queue.thread.id, queueLength: queue.messages.length, error: error.message });
    await pauseQueue(queue, 'send-failed').catch(reportError);
    if (message.pendingRevert && state.connected && state.options === options && state.thread?.id === threadId) {
      checkRevertedEdits(queue, [message]).catch(reportError);
    }
    reportError(scheduling || error.requestNotSent ? error : `Queued message was not confirmed: ${error.message} Check history before retrying.`);
  } finally {
    if (attempted) deferredQueueRows.delete(message);
    if (pendingSend && queue.pendingSend === pendingSend) delete queue.pendingSend;
    if (scheduling && attempted) {
      state.dispatching.delete(queue.key);
      updateBusy();
    } else renderQueue();
  }
  if (scheduling && attempted && state.options === options) await refreshSchedules().catch(sent ? reportError : () => {});
  return sent;
}
async function flushQueue(threadId, repairReasoning = false) {
  const queue = state.queues.get(queueKey(threadId));
  if (api.mobile && state.connecting) return;
  if (!queue || queue.editing || queue.saving || queueLocked(queue) || !state.connected || composerSends.has(queue.key) || state.dispatching.has(queue.key) || (state.loading && state.thread?.id === threadId)) return;
  const steering = queue.steering;
  if (steering) {
    if (!steering.ready) return;
    if (steering.delivery) { steering.flushPending = true; return; }
    if (steering.options !== state.options || !queue.messages.includes(steering.message)) {
      await pauseQueue(queue, 'steer-changed'); return;
    }
    if (!steering.followsCurrentTurn && state.active.get(threadId) !== steering.turnId) {
      if (turnBlocksSend(threadId)) return;
      if (!steering.completed) {
        await pauseQueue(queue, 'steer-unconfirmed');
        if (queue.machine === accessKey()) showError('Could not confirm that the active turn finished. The message is still queued.', { threadId });
        return;
      }
    }
    steering.flushPending = false;
    let resume;
    try {
      steering.delivery = sendQueued(queue, steering.message, steering, true);
      const sent = await steering.delivery;
      if (queue.steering !== steering) return;
      if (sent) queue.steering = null;
      resume = sent || steering.flushPending;
    } finally { steering.delivery = null; renderQueue(); }
    if (resume && state.options === steering.options && state.queues.get(queue.key) === queue) await flushQueue(threadId);
    return;
  }
  if (workflows.get(threadId)?.queued) return;
  const pendingRetry = queue.paused ? pendingQueueRetry(queue) : null;
  const retry = pendingRetry?.ready ? pendingRetry : null;
  const message = queue.paused ? retry?.message : queue.messages[0];
  if (!message || needsEditCheck(message) || !message.scheduleHours && turnBlocksSend(threadId)) return;
  if (message.workflowShortcut && state.nativeQueues.get(threadId)?.items.length) return;
  await sendQueued(queue, message, null, repairReasoning || Boolean(retry), retry);
  if (!queue.paused && queue.messages.length && state.queues.get(queueKey(threadId)) === queue && !turnBlocksSend(threadId)) await flushQueue(threadId);
}
function resumeQueueAfterNavigation(threadId) {
  if (threadId) flushQueue(threadId).catch(threadErrorHandler(threadId));
}
function shortcutBehavior(shortcut) { return shortcut?.workflow ? 'workflow' : shortcut?.mode || 'send'; }

function renderWorkflow() {
  const id = state.thread?.id, run = workflows.get(id);
  const text = run?.status || workflowResults.get(id)?.text;
  $('workflow-status').hidden = !text;
  $('workflow-status').firstElementChild.textContent = text || '';
  $('stop-workflow').textContent = run ? 'Stop workflow' : 'Dismiss';
}
function endWorkflow(id, result, verdict, followUps) {
  const run = workflows.get(id);
  if (!run) {
    if (!result && workflowResults.delete(id) && state.thread?.id === id) renderWorkflow();
    return;
  }
  workflows.delete(id);
  const queue = run.queued && state.queues.get(run.queued.machine + ':' + id);
  api.workflowFinished?.(verdict === 'DONE', verdict ? queue : followUps);
  if (!verdict && queue?.messages.length && !queue.paused) pauseQueue(queue, 'workflow-stopped').catch(threadErrorHandler(id));
  if (run.checkId) api.cancelWorkflowCheck?.(run.checkId);
  run.resolve?.(null);
  if (result) {
    if (verdict) chimeIfFinished(id);
    const notice = { text: run.label + ' · ' + result };
    workflowResults.set(id, notice);
    if (workflowResults.size > 50) workflowResults.delete(workflowResults.keys().next().value);
    if (verdict === 'DONE') setTimeout(() => {
      if (workflowResults.get(id) === notice) endWorkflow(id);
    }, 5000);
  }
  updateWorkflowActivity();
  updateBusy(id);
}
async function interruptWorkflow(id, turnId, turn) {
  if (!turnId || state.active.get(id) !== turnId) return;
  const params = { threadId: id, turnId };
  const report = threadErrorHandler(id);
  if (identityProvider(id) === 'zcode') {
    const warn = () => report(new Error('Workflow stopped, but ZCode may still be running. Check the current task.'));
    if (!turn.sourceCommandId || !turn.historyEpoch) return warn();
    params.expectedRun = { commandId: turn.sourceCommandId, historyEpoch: turn.historyEpoch };
    const result = await rpc('turn/interrupt', params).catch(report);
    if (result?.skipped && state.active.get(id) === turnId) warn();
    return;
  }
  await rpc('turn/interrupt', params).catch(report);
}
$('stop-workflow').onclick = async () => {
  const id = state.thread?.id, run = workflows.get(id);
  workflowResults.delete(id);
  if (!run) { renderWorkflow(); return; }
  run.stopRequested = true;
  endWorkflow(id, 'Stopped');
  await interruptWorkflow(id, run.turnId, run);
};
function workflowReply(turn) {
  return turn.items?.findLast(item => item.type === 'agentMessage' && item.phase !== 'commentary')?.text?.trim();
}
async function readWorkflowTurn(id, turnId, current, expected) {
  let failure;
  for (const delay of [0, ...historyConfirmationRetryDelays]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    if (!current()) return {};
    const result = await readLatestTurn(id, turnId, current, true, expected);
    if (!current()) return {};
    const { latest, reply } = result;
    if (!expected?.sourceCommandId || latest?.id !== turnId || latest.statusKnown === false) return result;
    if (latest.status === 'inProgress') failure = 'Workflow stopped because conversation history still shows the step as running. Check the latest reply before restarting.';
    else if (expected.needsReply && latest.status === 'completed' && !reply) failure = 'No final reply to evaluate.';
    else return result;
  }
  throw new Error(failure);
}
async function completedWorkflowReply(id, turnId, current, expected) {
  const { latest, reply } = await readWorkflowTurn(id, turnId, current, expected);
  if (current() && latest?.id === turnId && latest.statusKnown !== false && latest.status === 'completed') return reply;
}
function workflowOwnerChanged(run, turn) {
  return run.sourceCommandId && turn.sourceCommandId && (!matchesTurnCommand(run, turn) ||
    run.historyEpoch && turn.historyEpoch && run.historyEpoch !== turn.historyEpoch);
}
async function workflowCompletion(id, turn, verify = false) {
  const run = workflows.get(id);
  if (!run) return;
  if (run.sending) {
    const key = turn.sourceCommandId || turn.id;
    if (!run.early.has(key)) run.early.set(key, { turn, verify });
  } else if (run.resolve && run.turnId === turn.id && (!turn.sourceCommandId || matchesTurnCommand(run, turn))) {
    if (run.verifying && turn.status === 'completed' && !workflowReply(turn)) return;
    let reply;
    if (verify) {
      if (!run.sourceCommandId || run.verifying) return;
      const check = run.verifying = {};
      const current = () => workflows.get(id) === run && run.verifying === check && run.resolve;
      try {
        const result = await readWorkflowTurn(id, run.turnId, current, run);
        if (!current()) return;
        turn = result.latest;
        reply = result.reply;
        if (turn?.id !== run.turnId || turn.statusKnown === false) throw new Error('Could not verify the workflow step in conversation history.');
      } catch (error) {
        if (current()) { endWorkflow(id, 'Stopped'); showError(error, { threadId: id }); }
        return;
      } finally { if (run.verifying === check) run.verifying = null; }
    }
    const queue = state.queues.get(queueKey(id));
    const steering = queue?.steering;
    if (!run.queued && queue?.messages.some(message => !steering?.delivery || message !== steering.message)) {
      return endWorkflow(id, undefined, undefined, turn.status === 'completed' ? queue : undefined);
    }
    run.reply = reply;
    run.resolve(steering?.delivery ? steering.delivery.then(sent => sent ? turn : null) : turn);
    run.resolve = null;
  }
}
async function runWorkflow(shortcut, queued, expectedCompletedTurnId) {
  const thread = queued?.thread || state.thread, id = thread.id, key = queueKey(id), options = state.options;
  const { steps, condition, maxIterations, usePreviousReply, previousReplyPrompt, evaluationPrompt = $('workflow-evaluation-prompt').defaultValue } = shortcut.workflow;
  const message = queued || workflowMessage(thread);
  const run = { label: shortcut.label, early: new Map(), queued };
  const current = () => workflows.get(id) === run && options === state.options && state.connected;
  const progress = text => { run.status = run.label + ' · ' + text; if (state.thread?.id === id) renderWorkflow(); };
  const available = () => current() && !state.connecting && !turnBlocksSend(id) && !interactionStatus(id) &&
    (queued || !state.queues.get(key)?.messages.length && (!composerSends.has(key) || composerSends.get(key).scheduling)) && !state.nativeQueues.get(id)?.items.length &&
    !state.dispatching.has(key) && !conversationReadOnly(thread) && state.archiving?.threadId !== id;
  const wait = turn => new Promise(resolve => {
    run.turnId = turn.id;
    run.sourceCommandId = turn.sourceCommandId;
    run.historyEpoch = turn.historyEpoch;
    run.verifying = null;
    run.resolve = resolve;
  });
  const evaluate = async (reply, prompt, previous = false) => {
    run.checkId = crypto.randomUUID();
    try {
      return await api.workflowVerdict(condition, reply, { prompt, previous, responseRules: shortcut.workflow.responseRules }, run.checkId);
    } finally { run.checkId = null; }
  };
  workflows.set(id, run);
  updateWorkflowActivity();
  workflowResults.delete(id);
  progress('Preparing…');
  updateBusy(id);
  try {
    if (api.workflowReady === false) throw new Error('Add an OpenRouter key in Settings to run workflows.');
    if (queued && !api.workflowVerdict) throw new Error('Workflows are unavailable on this device.');
    const skills = await resolvePromptSkills([shortcut.prompt, ...steps].join(' '), true, thread);
    if (!current()) return;
    const previous = queuedWorkflowReplies.get(queued);
    async function step(prompt, status, needsReply = false) {
      if (!available()) throw new Error('Conversation busy or unavailable.');
      progress(status);
      if (!state.owned.has(id)) await ensureWritable(id);
      if (!available()) throw new Error('Conversation changed before the next step.');
      const text = prompt.trim();
      const input = [{ type: 'text', text, text_elements: [] }, ...matchingSkillInputs(text, skills)];
      run.needsReply = needsReply;
      run.owner = null;
      run.sending = true;
      const started = await submitMessage({ ...message, text, input, workflowStep: true, expectedCompletedTurnId });
      if (!started?.id || started.status === 'queued') throw new Error('The agent did not start the step immediately. Check its queue.');
      expectedCompletedTurnId = undefined;
      const queue = queued && state.queues.get(key);
      if (queue?.messages.includes(queued)) {
        queue.messages = queue.messages.filter(entry => entry !== queued);
        await persistQueue(queue);
      }
      run.sending = false;
      if (run.stopRequested && options === state.options) await interruptWorkflow(id, started.id, started);
      if (run.owner?.id === started.id && workflowOwnerChanged(started, run.owner) && current()) return endWorkflow(id, 'Stopped · another task took over');
      if (options !== state.options || !state.connected) return;
      let early = run.early.get(started.sourceCommandId) || run.early.get(started.id);
      if ((!early || early.verify) && isTerminalTurn(started)) early = { turn: started };
      const completed = early?.turn;
      run.early.clear();
      const pending = current() && wait(started);
      if (completed && state.active.get(id) === started.id) {
        handleNotification({ method: 'turn/completed', params: { threadId: id, turn: completed } });
      } else {
        if (pending && completed) workflowCompletion(id, completed, early.verify);
        // A follow-up can end the workflow before it records the completion.
        if (completed?.status === 'completed' || state.finished.has(started.id)) flushQueue(id).catch(threadErrorHandler(id));
      }
      if (!pending) return;
      const turn = await pending;
      run.turnId = null;
      if (!current()) return;
      if (!turn || !isTerminalTurn(turn) || turn.status !== 'completed') throw new Error('Step did not complete successfully.');
      return turn;
    }
    const previousId = observedTurns.get(key);
    let startWithSteps = false;
    if (usePreviousReply && previousId && available()) {
      progress('OpenRouter checking the previous reply…');
      const received = previous?.id === previousId && previous.reply;
      const reply = received || await completedWorkflowReply(id, previousId, current).catch(error => {
        trace('workflow.previous-reply.unavailable', { threadId: id, error: error.message });
      });
      if (!current()) return;
      if (reply && reply.length <= 32000) {
        const verdict = await evaluate(reply, previousReplyPrompt, true);
        if (!current()) return;
        startWithSteps = verdict === 'START' && observedTurns.get(key) === previousId;
      }
    }
    for (let iteration = 0; iteration <= maxIterations && current(); iteration++) {
      const count = iteration + '/' + maxIterations;
      if (iteration || !startWithSteps) {
        const turn = await step(shortcut.prompt, 'Checking · ' + count + ' iterations used', true);
        if (!current()) return;
        const reply = run.reply || workflowReply(turn) || await completedWorkflowReply(id, turn.id, current, run);
        if (!current()) return;
        if (!reply) throw new Error('No final reply to evaluate.');
        progress('OpenRouter checking · ' + count);
        const verdict = await evaluate(reply, evaluationPrompt);
        if (!current()) return;
        if (verdict === 'DONE') return endWorkflow(id, 'Condition met · ' + count, verdict);
        if (verdict !== 'CONTINUE') throw new Error('Unclear workflow verdict.');
        if (iteration === maxIterations) return endWorkflow(id, 'Limit reached · condition unmet', verdict);
      }
      for (const [index, prompt] of steps.entries()) {
        await step(prompt, 'Iteration ' + (iteration + 1) + '/' + maxIterations + ' · Step ' + (index + 1) + '/' + steps.length);
        if (!current()) return;
      }
    }
  } catch (error) {
    const queue = state.queues.get(key);
    if (run.sending && options === state.options && queue?.messages.length && !queue.paused) {
      await pauseQueue(queue, 'send-failed').catch(threadErrorHandler(id));
    }
    if (current()) showError(error, { threadId: id });
  } finally {
    if (workflows.get(id) === run) endWorkflow(id, 'Stopped');
  }
}
function shortcutUnavailable(shortcut) {
  if (shortcutBehavior(shortcut) === 'workflow') {
    const id = state.thread?.id;
    if (switchingAgent() || !api.workflowVerdict || !id || workflows.has(id)) return true;
  }
  if (openingConversation() || resending()) return true;
  if (shortcutBehavior(shortcut) === 'fill') return state.connecting && (state.connected || !canUseOffline()) || composerSending() || state.loading || state.commandBusy || drafts.suspended;
  return Boolean(state.messageEdit) || conversationReadOnly() || modelUnavailable() || !state.connected || state.connecting || state.loading || state.commandBusy || queueLocked(state.queues.get(queueKey(state.thread?.id)));
}
function promptSkillNames(text) { return [...new Set(text.split(/\s+/).filter(token => /^\$[a-zA-Z_][\w:.-]*$/.test(token)).map(token => token.slice(1)))]; }
async function resolvePromptSkills(text, required = false, thread = state.thread) {
  const names = promptSkillNames(text);
  if (!names.length) return [];
  const result = await rpc('skills/list', { ...skillQuery(thread), ...(thread && thread !== state.thread && { provider: threadProvider(thread) }), forceReload: false });
  const skills = (result.data || []).flatMap(entry => entry.skills || []).filter(skill => skill.enabled !== false && typeof skill.path === 'string');
  if (required) for (const name of names) if (!skills.some(skill => skill.name === name)) throw new Error(`Skill $${name} is unavailable in this conversation.`);
  return skills;
}
function workflowMessage(thread) {
  return { thread, machine: accessKey(), access: policy(), mode: modes.plan ? 'plan' : 'default', ...composerModelSettings() };
}
async function runShortcut(shortcut) {
  if (shortcutUnavailable(shortcut)) return;
  if (!shortcut.workflow && shortcut.mode === 'fill') {
    const prompt = $('prompt');
    prompt.value += (prompt.value && !prompt.value.endsWith('\n') ? '\n' : '') + shortcut.prompt;
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
    prompt.focus(); prompt.setSelectionRange(prompt.value.length, prompt.value.length);
    return;
  }
  const options = state.options, selection = state.selection, failure = state.lastSendFailure;
  const accessRevision = workflowAccessRevision;
  let pendingSend = composerSend();
  const last = state.shortcutTask;
  const previous = last?.options === options && last?.selection === selection ? last : null;
  const waiting = previous && !previous.finished;
  let workflow;
  if (shortcut.workflow) {
    const id = state.thread.id, key = queueKey(id);
    if (!waiting && !pendingSend && !turnBlocksSend(id) && !state.dispatching.has(key) && !state.queues.get(key)?.messages.length && !state.nativeQueues.get(id)?.items.length) {
      return runWorkflow(shortcut).catch(threadErrorHandler(id));
    }
    workflow = { ...workflowMessage(state.thread), draftId: crypto.randomUUID(), workflowShortcut: shortcut, text: shortcut.label, images: [], input: [] };
  }
  const current = () => options === state.options && state.connected && (workflow ? workflow.machine === accessKey() : selection === state.selection);
  const job = { finished: false, options, selection };
  const execute = async result => {
    if (!current()) return;
    if (pendingSend) { await pendingSend.ready; if (!current() || !(workflow || state.thread)) return; }
    const skills = workflow ? [] : await resolvePromptSkills(shortcut.prompt, true);
    const currentSend = workflow ? composerSends.get(queueKey(workflow.thread.id)) : composerSend();
    if (currentSend && currentSend !== pendingSend) {
      pendingSend = currentSend;
      await pendingSend.ready;
      if (!current() || !(workflow || state.thread)) return;
    }
    const failed = state.lastSendFailure;
    const sendFailed = failed !== failure && failed?.options === options && failed?.selection === selection;
    if (!current() || (!workflow && shortcutUnavailable(shortcut))) return;
    const paused = pendingSend?.failed || sendFailed || waiting && (!result || result.failed);
    if (!workflow) return send(null, false, { shortcut: shortcut.prompt, skills, paused });
    const editing = state.messageEdit?.thread.id === workflow.thread.id;
    const queue = await enqueueMessage(workflow, paused || editing || accessRevision !== workflowAccessRevision);
    flushQueue(workflow.thread.id).catch(threadErrorHandler(workflow.thread.id));
    return { failed: queue.paused && !queue.interruptionPause, options, selection };
  };
  const pending = workflow && !waiting ? execute() : (previous?.promise || Promise.resolve()).then(execute);
  job.promise = pending.catch(error => { if (current()) showError(error, workflow && { threadId: workflow.thread.id }); }).finally(() => { job.finished = true; });
  state.shortcutTask = job;
  return job.promise;
}
const shortcutDragType = 'application/x-remote-codex-shortcut';
const shortcutMode = $('shortcut-form').elements.namedItem('shortcut-mode');
let draggedShortcut = null;
function showShortcutProposal({ id, source, before, after }) {
  const dialog = $('shortcut-approval');
  if (!after) {
    if (dialog.dataset.request === id) {
      if (machineView) machineView.approval.hidden = true;
      dialog.close();
    }
    return;
  }
  dialog.dataset.request = id;
  $('shortcut-approval-title').textContent = before ? 'Update shortcut?' : 'Create shortcut?';
  $('shortcut-source').textContent = source + ' requested this change. Saving won’t run the shortcut.';
  const preview = $('shortcut-preview');
  preview.replaceChildren();
  for (const item of [before, after]) {
    if (!item) continue;
    const heading = document.createElement('strong'), body = document.createElement('pre');
    heading.textContent = (item === before ? 'Current' : 'Proposed') + ' · ' + item.label + ' · ' +
      (item.workflow ? 'Workflow' : item.mode === 'fill' ? 'Fill prompt only' : 'Send immediately');
    body.textContent = item.prompt + (item.workflow ? '\n\n' + JSON.stringify(item.workflow, null, 2) : '');
    preview.append(heading, body);
  }
  const answer = approved => { dialog.close(); api.answerShortcut(id, approved); };
  $('reject-shortcut').onclick = () => answer(false);
  $('approve-shortcut').onclick = () => answer(true);
  dialog.oncancel = () => answer(false);
  if (machineView?.current() === false) machineView.approval.hidden = false;
  else dialog.showModal();
  preview.scrollTop = 0;
}
api.onShortcutProposal?.(showShortcutProposal);
function promptShortcuts() { return preferences.shortcuts ?? defaultShortcuts; }
function shareShortcuts() {
  if (state.savingShortcut) return;
  const dialog = $('share-dialog'), list = $('share-list'), all = $('share-all');
  const load = $('import-shortcuts'), confirm = $('share-confirm'), cancel = $('share-cancel'), error = $('share-error');
  const existing = preferences.shortcuts ?? defaultShortcuts;
  const revision = api.mobile ? preferences.shortcutRevision ?? 0 : preferences.shortcuts ?? null;
  let items = existing, busy = false;
  const selected = () => items.filter((_, index) => list.children[index].querySelector('input').checked);
  function update() {
    const count = selected().length;
    all.checked = count > 0 && count === items.length;
    all.indeterminate = count > 0 && count < items.length;
    all.disabled = busy || !items.length;
    list.inert = busy;
    load.disabled = cancel.disabled = busy;
    confirm.disabled = busy || !count;
    confirm.textContent = (items === existing ? 'Export' : 'Import') + ' selected (' + count + ')';
  }
  function render() {
    const importing = items !== existing;
    $('share-title').textContent = importing ? 'Import shortcuts' : 'Export shortcuts';
    $('share-hint').textContent = importing
      ? 'Review prompts before importing. Selected shortcuts are added without running them. Exact duplicates are skipped.'
      : 'Select shortcuts to save as JSON. Check prompts and workflow steps for private information before sharing.';
    list.replaceChildren();
    for (const shortcut of items) {
      const row = document.createElement('div'), label = document.createElement('label'), box = document.createElement('input');
      box.type = 'checkbox'; box.checked = importing;
      label.className = 'checkbox-label'; label.append(box, shortcut.label);
      const preview = document.createElement('details'), summary = document.createElement('summary'), text = document.createElement('pre');
      summary.textContent = shortcut.workflow ? 'Workflow' : shortcut.mode === 'fill' ? 'Fill prompt' : 'Send';
      text.textContent = shortcut.prompt + (shortcut.workflow ? '\n\n' + JSON.stringify(shortcut.workflow, null, 2) : '');
      preview.append(summary, text); row.append(label, preview); list.append(row);
    }
    update();
  }
  async function perform(action) {
    if (busy) return;
    busy = true; error.hidden = true; update();
    try { await action(); }
    catch (reason) { error.textContent = errorMessage(reason.message); error.hidden = false; }
    finally { busy = false; update(); }
  }
  list.onchange = update;
  all.onchange = () => { for (const box of list.querySelectorAll('input')) box.checked = all.checked; update(); };
  cancel.onclick = () => dialog.close();
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  load.onclick = () => perform(async () => {
    const incoming = await api.importShortcuts(existing);
    if (!incoming) return;
    if (!incoming.length) throw new Error('All shortcuts in this file are already saved.');
    items = incoming; render();
  });
  confirm.onclick = () => perform(async () => {
    const chosen = selected();
    if (items === existing) {
      if (!await api.exportShortcuts(chosen)) return;
    } else {
      if (existing.length + chosen.length > 50) throw new Error('Select fewer shortcuts. You can save up to 50 in total.');
      await savePreferences({ shortcuts: [...existing, ...chosen] }, revision);
    }
    dialog.close();
  });
  error.hidden = true; render(); dialog.showModal();
}
$('share-shortcuts').onclick = shareShortcuts;
function selectShortcutTab(selected) {
  for (const tab of $('shortcut-tabs').children) {
    const panel = $(tab.getAttribute('aria-controls'));
    panel.hidden = panel.disabled = tab !== selected;
    tab.tabIndex = tab === selected ? 0 : -1;
    tab.setAttribute('aria-selected', String(tab === selected));
  }
  $('shortcut-error').hidden = true;
}
for (const tab of $('shortcut-tabs').children) tab.onclick = () => selectShortcutTab(tab);
$('shortcut-tabs').onkeydown = event => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) || state.savingShortcut) return;
  event.preventDefault();
  const tab = event.key === 'Home' ? $('simple-tab') : event.key === 'End' ? $('workflow-tab')
    : event.target === $('simple-tab') ? $('workflow-tab') : $('simple-tab');
  selectShortcutTab(tab);
  tab.focus();
};
const workflowSteps = () => [...$('workflow-steps').querySelectorAll('textarea')].map(input => input.value);
function renderWorkflowSteps(steps) {
  const list = $('workflow-steps');
  list.replaceChildren();
  steps.forEach((text, index) => {
    const row = document.createElement('div'), label = document.createElement('label'), input = document.createElement('textarea');
    row.className = 'workflow-controls';
    input.id = label.htmlFor = 'workflow-step-' + index;
    input.value = text; input.rows = 2; input.maxLength = 20000; input.required = true;
    label.textContent = 'Step ' + (index + 1);
    row.append(label);
    const action = (title, change) => {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'subtle'; button.textContent = title;
      button.onclick = () => { const values = workflowSteps(); change(values); renderWorkflowSteps(values); };
      row.append(button);
    };
    if (index) action('Move up', values => values.splice(index - 1, 0, ...values.splice(index, 1)));
    if (steps.length > 1) action('Remove', values => values.splice(index, 1));
    list.append(row, input);
  });
  $('add-workflow-step').hidden = steps.length >= 10;
}
$('add-workflow-step').onclick = () => {
  renderWorkflowSteps([...workflowSteps(), '']);
  $('workflow-steps').lastElementChild.focus();
};
const responseActions = {
  DONE: 'Finish workflow', CONTINUE: 'Run steps', BLOCKED: 'Stop for input', UNCLEAR: 'Retry or stop',
  START: 'Start with steps', CHECK: 'Run fresh check'
};
function renderResponseRules(rules = defaultResponseRules) {
  $('workflow-instructions').value = rules.instructions;
  $('workflow-retries').value = rules.retries;
  for (const [container, actions] of [[$('workflow-check-rules'), checkActions], [$('workflow-start-rules'), previousActions]]) {
    const heading = document.createElement('strong');
    heading.textContent = actions === checkActions ? 'After each check' : 'For the previous reply';
    container.replaceChildren(heading);
    for (const action of actions) {
      const row = document.createElement('div'), label = document.createElement('label');
      const word = document.createElement('input'), when = document.createElement('textarea');
      row.className = 'workflow-rule';
      word.id = label.htmlFor = 'workflow-word-' + action;
      label.textContent = responseActions[action];
      word.value = rules[action].word; word.maxLength = 24; word.spellcheck = false;
      when.id = 'workflow-when-' + action;
      when.setAttribute('aria-label', 'When to ' + responseActions[action].toLowerCase());
      when.value = rules[action].when; when.maxLength = 500; when.rows = 2;
      controls.set(word.id, word); controls.set(when.id, when);
      row.append(label, word, when); container.append(row);
    }
  }
  previewWorkflowRules();
}
function readResponseRules() {
  const rules = { instructions: $('workflow-instructions').value.trim(), retries: Number($('workflow-retries').value) };
  for (const action of Object.keys(responseActions)) {
    rules[action] = { word: $('workflow-word-' + action).value.trim(), when: $('workflow-when-' + action).value.trim() };
  }
  return rules;
}
function previewWorkflowRules() {
  if (!$('workflow-preview').open) return;
  const rules = readResponseRules();
  const prompts = ['After each check\n' + workflowSystemPrompt($('workflow-evaluation-prompt').value, rules, false)];
  if ($('workflow-use-previous').checked) prompts.unshift('Previous reply\n' + workflowSystemPrompt($('workflow-previous-prompt').value, rules, true));
  $('workflow-preview').querySelector('pre').textContent = prompts.join('\n\n');
}
$('workflow-preview').ontoggle = previewWorkflowRules;
$('workflow-settings').oninput = previewWorkflowRules;
$('reset-workflow-rules').onclick = () => renderResponseRules();
function updatePreviousReplySettings() {
  const enabled = $('workflow-use-previous').checked;
  $('workflow-previous-settings').hidden = !enabled;
  $('workflow-start-rules').hidden = !enabled;
  $('workflow-previous-prompt').disabled = !enabled;
}
$('workflow-use-previous').onchange = updatePreviousReplySettings;
function editShortcut(id = null) {
  if (state.savingShortcut) return;
  const shortcut = id ? promptShortcuts().find(item => item.id === id) : null;
  if (id && !shortcut) return;
  state.shortcutEdit = shortcut;
  state.shortcutEditBase = preferences.shortcuts ?? null;
  state.shortcutEditRevision = api.mobile ? preferences.shortcutRevision ?? 0 : state.shortcutEditBase;
  $('shortcut-label').value = shortcut?.label || '';
  $('shortcut-tabs').hidden = !api.workflowVerdict;
  selectShortcutTab(shortcut?.workflow ? $('workflow-tab') : $('simple-tab'));
  shortcutMode.value = shortcut?.mode || 'send';
  $('shortcut-prompt').value = $('workflow-prompt').value = shortcut?.prompt || '';
  $('workflow-condition').value = shortcut?.workflow?.condition || '';
  $('workflow-use-previous').checked = Boolean(shortcut?.workflow?.usePreviousReply);
  $('workflow-previous-prompt').value = shortcut?.workflow?.previousReplyPrompt ?? $('workflow-previous-prompt').defaultValue;
  $('workflow-evaluation-prompt').value = shortcut?.workflow?.evaluationPrompt ?? $('workflow-evaluation-prompt').defaultValue;
  $('workflow-responses').open = $('workflow-preview').open = false;
  renderResponseRules(shortcut?.workflow?.responseRules);
  updatePreviousReplySettings();
  $('workflow-limit').value = shortcut?.workflow?.maxIterations ?? 5;
  renderWorkflowSteps(shortcut?.workflow?.steps || ['']);
  $('delete-shortcut').hidden = !shortcut;
  $('shortcut-dialog').showModal(); $('shortcut-label').focus();
}
function bindShortcutDrag(button, id) {
  const removeTarget = () => button.classList.remove('shortcut-drop-before', 'shortcut-drop-after');
  const valid = event => draggedShortcut && draggedShortcut.id !== id && !state.savingShortcut && event.dataTransfer?.types.includes(shortcutDragType);
  const after = event => {
    const { left, width } = button.getBoundingClientRect();
    return event.clientX >= left + width / 2;
  };
  button.draggable = true;
  button.ondragstart = event => {
    if (state.savingShortcut || !event.dataTransfer) { event.preventDefault(); return; }
    draggedShortcut = { id, button };
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(shortcutDragType, id);
    button.classList.add('shortcut-dragging');
  };
  button.ondragend = () => { if (draggedShortcut?.button === button) clearShortcutDrag(); };
  button.ondragover = event => {
    if (!valid(event)) return;
    event.preventDefault(); event.dataTransfer.dropEffect = 'move';
    const dropAfter = after(event);
    button.classList.toggle('shortcut-drop-before', !dropAfter);
    button.classList.toggle('shortcut-drop-after', dropAfter);
  };
  button.ondragleave = removeTarget;
  button.ondrop = event => {
    if (!valid(event) || event.dataTransfer.getData(shortcutDragType) !== draggedShortcut.id) return;
    event.preventDefault();
    const shortcutMove = { id: draggedShortcut.id, targetId: id, after: after(event) };
    clearShortcutDrag();
    return persistShortcuts({ shortcutMove });
  };
}
function clearShortcutDrag() {
  draggedShortcut = null;
  for (const button of $('shortcut-buttons').children) button.classList.remove('shortcut-dragging', 'shortcut-drop-before', 'shortcut-drop-after');
}
function renderShortcutSaveStatus(queued) {
  preferences.shortcutMoveQueued = Boolean(queued);
  $('shortcut-save-status').hidden = !queued;
}
function renderShortcuts() {
  draggedShortcut = null;
  $('shortcut-buttons').replaceChildren();
  const shortcuts = promptShortcuts();
  for (const shortcut of shortcuts) {
    const button = document.createElement('button'); button.type = 'button'; button.textContent = shortcut.label;
    button.dataset.mode = shortcutBehavior(shortcut); button.disabled = shortcutUnavailable(shortcut);
    button.title = `${shortcut.prompt}\n${shortcut.workflow ? 'Workflow · OpenRouter · up to ' + shortcut.workflow.maxIterations + ' iterations' : shortcut.mode === 'fill' ? 'Fill prompt only' : 'Send or queue immediately'} · Right-click to edit`;
    if (shortcuts.length > 1) { button.title += ' · Drag to reorder'; bindShortcutDrag(button, shortcut.id); }
    button.onclick = () => runShortcut(shortcut);
    button.oncontextmenu = event => { event.preventDefault(); editShortcut(shortcut.id); };
    $('shortcut-buttons').append(button);
  }
}
async function persistShortcuts(patch) {
  if (state.savingShortcut) return;
  state.savingShortcut = true;
  const editing = $('shortcut-dialog').open;
  if (editing && patch.shortcuts && state.shortcutEdit?.workflow && !patch.shortcuts.some(item => item.id === state.shortcutEdit.id && item.workflow)) {
    patch.removeWorkflowId = state.shortcutEdit.id;
  }
  for (const button of $('shortcut-form').querySelectorAll('button')) button.disabled = true;
  try { await savePreferences(patch, editing ? state.shortcutEditRevision : undefined); if (editing) $('shortcut-dialog').close(); }
  catch (error) {
    if (editing) { $('shortcut-error').textContent = error.message; $('shortcut-error').hidden = false; }
    else showError(`Could not reorder shortcuts: ${error.message}`);
  }
  finally { state.savingShortcut = false; for (const button of $('shortcut-form').querySelectorAll('button')) button.disabled = false; }
}
$('add-shortcut').onclick = () => editShortcut();
$('cancel-shortcut').onclick = () => $('shortcut-dialog').close();
$('shortcut-dialog').oncancel = event => { if (state.savingShortcut) event.preventDefault(); };
$('shortcut-form').onsubmit = event => {
  event.preventDefault();
  const workflow = !$('workflow-settings').hidden;
  const prompt = $(workflow ? 'workflow-prompt' : 'shortcut-prompt').value;
  const shortcut = { id: state.shortcutEdit?.id || crypto.randomUUID(), label: $('shortcut-label').value.trim(), prompt, mode: workflow ? 'fill' : shortcutMode.value };
  if (!shortcut.label || !shortcut.prompt.trim()) return;
  if (workflow) {
    const usePreviousReply = $('workflow-use-previous').checked;
    const previousReplyPrompt = $('workflow-previous-prompt').value.trim();
    const evaluationPrompt = $('workflow-evaluation-prompt').value.trim();
    const responseRules = readResponseRules();
    if (!validResponseRules(responseRules)) {
      $('workflow-responses').open = true;
      $('workflow-start-rules').hidden = false;
      $('shortcut-error').textContent = 'Give each action a condition and a unique response word (1–24 letters, digits, underscores or hyphens).';
      $('shortcut-error').hidden = false; return;
    }
    shortcut.workflow = {
      condition: $('workflow-condition').value.trim(), steps: workflowSteps(), maxIterations: $('workflow-limit').valueAsNumber,
      usePreviousReply, evaluationPrompt, responseRules, ...(previousReplyPrompt && { previousReplyPrompt })
    };
    if (!shortcut.workflow.condition || !evaluationPrompt || usePreviousReply && !previousReplyPrompt || shortcut.workflow.steps.some(step => !step.trim())) {
      $('shortcut-error').textContent = 'Enter the stop condition, OpenRouter prompts and all steps.';
      $('shortcut-error').hidden = false; return;
    }
  }
  const original = state.shortcutEditBase ?? defaultShortcuts;
  const shortcuts = state.shortcutEdit ? original.map(item => item.id === shortcut.id ? shortcut : item) : [...original, shortcut];
  return persistShortcuts({ shortcuts });
};
$('delete-shortcut').onclick = () => persistShortcuts({ shortcuts: (state.shortcutEditBase ?? defaultShortcuts).filter(item => item.id !== state.shortcutEdit?.id) });
renderShortcuts();
async function enqueueMessage(message, paused = false, first = false) {
  const threadId = message.thread.id, key = message.machine + ':' + threadId;
  const queue = state.queues.get(key) || { key, machine: message.machine, thread: message.thread, messages: [], paused: false };
  if (paused) markQueuePaused(queue);
  else if (!queue.messages.length) {
    queue.paused = false;
    queue.interruptionPause = null;
    delete queue.interruptionResume;
    delete queue.awaitedTurn;
    const checkingIdle = message.thread.status?.type === 'idle' && activeChecks.has(threadId);
    if (!turnBlocksSend(threadId) || checkingIdle) {
      deferredQueueRows.set(message, setTimeout(() => {
        deferredQueueRows.delete(message);
        if (state.thread?.id === threadId && queueKey(threadId) === key && state.queues.get(key) === queue && queue.messages.includes(message)) renderQueue();
      }, queueRowRevealDelay));
    }
  }
  if (first) queue.messages.unshift(message); else queue.messages.push(message);
  state.queues.set(key, queue);
  try { await persistQueue(queue); } catch (error) { queue.messages = queue.messages.filter(entry => entry !== message); throw error; }
  trace('send.queued', { machine: queue.machine, threadId: queue.thread.id, queueLength: queue.messages.length, paused: queue.paused });
  return queue;
}
function messageInput(text, images) {
  return [...(text ? [{ type: 'text', text, text_elements: [] }] : []), ...images.map(image => ({ type: 'image', url: image.url }))];
}
async function send(event, steer = false, action = null) {
  event?.preventDefault();
  if (openingConversation() || state.messageEdit || state.connecting || queueLocked(state.queues.get(queueKey(state.thread?.id)))) return;
  if (!state.connected && canUseOffline()) return;
  const shortcut = typeof action?.shortcut === 'string';
  const queueShortcut = shortcut && !action.answer;
  const rawText = shortcut ? action.shortcut : $('prompt').value; const text = rawText.trim();
  if (!action && !steer && /^\/[a-z-]*(?:\s|$)/i.test(text)) { await executeSlash(text); return; }
  if (state.commandBusy && !action) return;
  const images = shortcut ? [] : [...state.images];
  if ((!text && !images.length) || images.some(image => !image.url) || !state.connected || composerSending() && (!shortcut || !state.thread) || state.loading) return;
  if (modelUnavailable()) { showError(`${agentName()} model is unavailable. Reconnect or select another model.`); return; }
  if (conversationReadOnly()) { showError('Use this conversation on this computer before sending messages.'); return; }
  const delayHours = !steer && !action ? Number($('send-time').value) : 0;
  const switching = switchingAgent();
  if (switching && shortcut && ($('prompt').value || state.images.length)) {
    showError('Send or clear the current draft before switching agents with a shortcut.'); return;
  }
  if (switching && (delayHours || steer || action?.review || composerSending() || $('permissions').selectedOptions[0]?.disabled)) {
    showError('Select supported access and send a regular message to switch agents first.'); return;
  }
  const queuedWorkflow = workflows.get(state.thread?.id)?.queued;
  if (!switching && state.thread && !delayHours && !steer && !queuedWorkflow && !state.active.has(state.thread.id) && !workflows.get(state.thread.id)?.sending) endWorkflow(state.thread.id);
  dismissError();
  saveComposerDraft(); const originalDraft = drafts.target;
  const firstDraft = !state.thread && !shortcut && api.saveDraftIfEmpty ? { ...composerSnapshot(), images } : null;
  const input = messageInput(text, images);
  const recoveredSkills = !shortcut && drafts.recovery?.skills;
  const cachedSkills = skillInputs(text, action?.skills || recoveredSkills || []);
  const access = policy();
  const message = { draftId: crypto.randomUUID(), text, images, input: [...input, ...cachedSkills], access, review: Boolean(action?.review), ...(action?.screen && { screen: true }), mode: modes.plan ? 'plan' : 'default', ...composerModelSettings(), machine: accessKey(), thread: state.thread };
  const provider = selectedProvider();
  if (delayHours && canRepeat()) message.repeatHours = Number($('send-repeat').value);
  const expectedModel = !message.thread ? composerReasoningModel(provider, message.model)?.model ?? message.model : null;
  const draftEffort = shortcut ? null : reasoning.draftEffort;
  let explicitDefault = !message.thread && message.effort === ''
    && (draftEffort === '' || savedModelReasoning(message.machine, provider, expectedModel) === '');
  const cwd = $('workspace').value.trim();
  const projectId = projects.selected && identityProvider(projects.selected) === provider ? projects.selected : null;
  const options = state.options; const selection = state.selection;
  trace('send.requested', { machine: message.machine, threadId: state.thread?.id, delayHours, working: state.active.has(state.thread?.id), status: state.thread?.status?.type, queueLength: state.queues.get(queueKey(state.thread?.id))?.messages.length || 0, paused: Boolean(state.queues.get(queueKey(state.thread?.id))?.paused) });
  if (queueShortcut && message.thread && !switching) {
    try {
      const queue = await enqueueMessage(message, action.paused);
      if (state.thread?.id === message.thread.id && !turnBlocksSend(message.thread.id)) setTimelineFollowing(true);
      flushQueue(message.thread.id, true).catch(threadErrorHandler(message.thread.id));
      return { failed: queue.paused && !queue.interruptionPause, options, selection };
    } catch (error) { showError(error); return { failed: true, options, selection }; }
  }
  let readyThread, handedOff;
  const operation = { failed: false, scheduling: Boolean(delayHours), options, selection, ready: new Promise(resolve => { readyThread = resolve; }) };
  const sameConnection = () => options === state.options && state.connected;
  const sourceVisible = () => options === state.options && (message.thread ? state.thread?.id === message.thread.id : selection === state.selection);
  let sendKey, sendTarget = originalDraft, sendRevision = drafts.revision ?? null, expectedDraft = drafts.expected, clearedSelection, consumed = false;
  const bindSend = () => {
    sendKey = message.machine + ':' + message.thread.id;
    composerSends.set(sendKey, operation);
    if (state.sendOperation === operation) {
      state.sendOperation = null;
      state.sending = false;
    }
  };
  if (message.thread) bindSend();
  else { state.sendOperation = operation; state.sending = true; }
  updateBusy();
  try {
    if (!action?.skills && promptSkillNames(text).length) {
      const skills = await resolvePromptSkills(text);
      if (!sameConnection()) return;
      const fallback = cachedSkills.filter(cached => !skills.some(skill => skill.name === cached.name));
      message.input = [...input, ...matchingSkillInputs(text, [...skills, ...fallback])];
    }
    if (switching) {
      handedOff = await sendHandoff(message, provider, sameConnection);
      consumed = true;
      return operation;
    }
    if (!message.thread) {
      const result = await rpc('thread/start', { provider, cwd, historyMode: 'paginated', ...access, ...(provider === 'codex' && { serviceTier: null }), ...(projectId ? { projectId } : {}), ...(message.model ? { model: message.model } : {}) });
      if (!sameConnection()) return;
      if (!result.thread.model && typeof result.model === 'string' && identityProvider(result.model) === provider) result.thread.model = result.model;
      rememberNewChatModel(message.machine, message.model);
      const actualModel = result.thread.model;
      const catalogModel = actualModel ? state.models.find(model => model.model === actualModel) : undefined;
      const needsReasoningUpdate = actualModel && (actualModel !== expectedModel
        || message.effort && catalogModel?.supportedReasoningEfforts && !modelSupportsEffort(catalogModel, message.effort));
      if (needsReasoningUpdate) {
        const requestedEffort = message.effort || (explicitDefault ? '' : null);
        const preference = [
          draftEffort,
          localStorage.getItem(modelReasoningKey(message.machine, provider, actualModel)),
          requestedEffort,
          localStorage.getItem(reasoningKey(message.machine, provider))
        ].find(effort => effort === '' || modelSupportsEffort(catalogModel, effort));
        message.model = catalogModel ? actualModel : defaultModelFor(provider);
        message.effort = preference ?? '';
        explicitDefault = preference === '';
      }
      if (projectId && !result.thread.projectId) result.thread.projectId = projectId;
      const target = { machine: message.machine, kind: 'composer', threadId: result.thread.id, cwd: result.thread.cwd, projectId: result.thread.projectId || null };
      if (originalDraft && api.moveDraft) sendRevision = api.moveDraft(originalDraft, target, sendRevision) ?? null;
      if (firstDraft && sendRevision === null) sendRevision = api.saveDraftIfEmpty(target, firstDraft) ?? null;
      if (!result.thread.preview?.trim()) result.thread.preview = text || 'Image';
      state.newThreads.add(result.thread.id);
      state.owned.add(result.thread.id);
      modes.threads.set(result.thread.id, message.mode === 'plan');
      if (message.effort || explicitDefault) {
        result.thread.reasoningEffort = message.effort;
        rememberReasoning(reasoningKey(message.machine, threadProvider(result.thread), result.thread.id), message.effort);
      }
      if (message.speed && actualModel) {
        if (!speedTiers(catalogModel).some(tier => tier.id === message.speed)) message.speed = 'default';
        message.legacySpeed = Boolean(catalogModel?.additionalSpeedTiers && !catalogModel.serviceTiers);
      }
      const selectCreated = sourceVisible();
      message.thread = result.thread;
      bindSend();
      if (selectCreated) {
        drafts.target = null;
        setThread(result.thread);
        if (needsReasoningUpdate) {
          $('model').value = message.model;
          syncComposerAgent();
          updateEfforts({ draftEffort: message.effort });
        }
        if (message.speed) $('speed').value = message.speed;
        state.historyView = newHistoryView(result.thread);
        sendTarget = drafts.target;
        expectedDraft = drafts.expected;
      } else if (api.moveDraft) {
        sendTarget = target;
        expectedDraft = composerExpected(firstDraft);
      }
      state.threads = [result.thread, ...state.threads.filter(row => row.id !== result.thread.id)];
      renderThreads(); updateBusy();
      if (delayHours && provider !== 'zcode') {
        const name = (text || 'Scheduled image').replace(/\s+/g, ' ').slice(0, 80);
        await rpc('thread/name/set', { threadId: result.thread.id, name });
        if (sameConnection()) applyName(result.thread.id, name);
      }
    } else if (!delayHours && !state.owned.has(message.thread.id)) await ensureWritable(message.thread.id);
    if (!sameConnection()) return;
    const threadId = message.thread.id;
    if (message.review && turnBlocksSend(threadId)) throw new Error('Finish or stop the running turn before starting a review.');
    const checkingIdle = !delayHours && !steer && !shortcut && message.thread.status?.type === 'idle' && activeChecks.get(threadId);
    if (checkingIdle) {
      const becameActive = new Promise(resolve => { checkingIdle.releaseSend = resolve; });
      try { await Promise.race([checkingIdle.promise, becameActive]); } catch (error) { if (sameConnection()) throw error; }
      if (!sameConnection()) return;
      if (state.active.get(threadId) === checkingIdle.turnId && message.thread.status?.type === 'idle') throw new Error('Could not confirm the previous turn finished. Your draft is ready to send again.');
    }
    readyThread();
    const mobileDraft = api.mobile && !shortcut ? sendTarget : null;
    const savedMobileDraft = mobileDraft && api.draft(mobileDraft);
    if (savedMobileDraft?.sendUnconfirmed && (!api.consumeDraft || savedMobileDraft.revision === sendRevision)) {
      if (!window.confirm('The previous send was not confirmed. Have you checked the conversation and want to send this message?')) return;
    }
    if (queueShortcut) { await enqueueMessage(message, action.paused); return operation; }
    if (delayHours) {
      await api.scheduleMessage({ ...message, turnSettings: turnSettings(message) }, delayHours);
      trace('send.scheduled', { machine: message.machine, threadId: message.thread.id, delayHours });
      consumed = true;
      if (options === state.options) await refreshSchedules().catch(threadErrorHandler(threadId));
      return;
    }
    const key = queueKey(threadId);
    const queue = state.queues.get(key);
    const pendingEarlier = queue?.messages.length && (!queue.paused || queue.steering || pendingQueueRetry(queue));
    if (!steer && (turnBlocksSend(threadId) || state.dispatching.has(key) || pendingEarlier || workflows.get(threadId)?.queued)) {
      await enqueueMessage(message);
      consumed = true;
      if (action?.answer) return { queued: true };
      return;
    }
    if (!mobileDraft && !shortcut && sourceVisible() && (!api.consumeDraft || drafts.revision === sendRevision)) {
      clearedSelection = state.selection;
      $('prompt').value = ''; hideSlash(); state.images = []; renderImages();
    }
    const markMobileSend = sendUnconfirmed => {
      if (!mobileDraft) return;
      if (api.consumeDraft && (api.draft(mobileDraft)?.revision ?? null) !== sendRevision) return;
      const previous = sendRevision;
      sendRevision = api.saveDraft(mobileDraft, { text: rawText, images, sendUnconfirmed }) ?? null;
      if (sourceVisible() && drafts.revision === previous) drafts.revision = sendRevision;
    };
    markMobileSend(true);
    operation.previousTurnId = observedTurns.get(key);
    const resume = !steer && !message.review && beginQueueResume(queue, options);
    let turn;
    // People want to see what they just sent, wherever they were reading.
    if (sourceVisible()) setTimelineFollowing(true);
    try { turn = await submitMessage(message, steer, true); }
    catch (error) {
      if (!error.sendUnconfirmed) markMobileSend(false);
      if (!mobileDraft || !error.queueRequired || steer) throw error;
      await enqueueMessage(message, false, true);
    }
    if (mobileDraft && !api.consumeDraft) api.saveDraft(mobileDraft, { text: '', images: [], sendUnconfirmed: false });
    consumed = true;
    if (!steer && !message.review && ['codex', 'zcode'].includes(threadProvider(message.thread)) && turn?.id && turn.status !== 'queued') operation.startedTurn = turn;
    if (confirmQueueResume(queue, resume, turn)) await persistQueue(queue).catch(threadErrorHandler(threadId));
  } catch (error) {
    operation.failed = true; state.lastSendFailure = operation;
    trace('send.failed', { machine: message.machine, threadId: message.thread?.id, error: error.message });
    let failure = error;
    const queue = message.thread && state.queues.get(message.machine + ':' + message.thread.id);
    if (!switching && queue?.messages.length && options === state.options) await pauseQueue(queue, 'send-failed').catch(threadErrorHandler(queue.thread.id));
    let recoverToQueue = false;
    if (firstDraft && message.thread) {
      try { recoverToQueue = !sendTarget || sendRevision === null || api.draftRevision(sendTarget) !== sendRevision; }
      catch (draftError) {
        recoverToQueue = true;
        trace('draft.revision.failed', { threadId: message.thread.id, error: draftError.message });
      }
    }
    if (recoverToQueue) {
      const recovery = { ...message, text: rawText, scheduleHours: delayHours };
      try {
        await enqueueMessage(recovery, true, true);
        failure = `${error.message} The draft is in the paused queue. Check the conversation before retrying.`;
      } catch (saveError) {
        state.queues.get(sendKey)?.messages.unshift(recovery);
        failure = `${error.message} The draft is kept in this window. ${saveError.message}`;
      }
    }
    if (!shortcut && sourceVisible()) {
      if (recoverToQueue) {
        drafts.target = null;
        activateComposerDraft();
      } else if (!api.consumeDraft || drafts.revision === sendRevision) {
        if (delayHours) setSendTime(delayHours, message.repeatHours);
        if (!$('prompt').value) $('prompt').value = rawText;
        state.images = images; renderImages();
      }
    }
    if (options === state.options) {
      if (!message.thread && originalDraft) showError(failure, { draftKey: newDraftKey(originalDraft, provider), provider, revision: sendRevision, kind: shortcut ? 'shortcut' : undefined });
      else if (message.thread || selection === state.selection) showError(failure, { threadId: message.thread?.id });
    }
  } finally {
    if (state.sendOperation === operation) {
      state.sendOperation = null;
      state.sending = false;
    }
    if (composerSends.get(sendKey) === operation) composerSends.delete(sendKey);
    readyThread();
    if (consumed && !shortcut) {
      let cleared = true;
      if (sendTarget && api.consumeDraft) {
        try {
          cleared = consumeSentDraft(sendTarget, sendRevision, operation, message);
          if (cleared) cacheDraftIndicator(sendTarget, false);
        } catch (error) {
          cleared = false;
          showError(error, { threadId: message.thread?.id });
        }
      }
      if (!sourceVisible()) {
        if (!api.consumeDraft) clearDraft(sendTarget, expectedDraft);
      } else if (!cleared) {
        drafts.target = null;
        activateComposerDraft();
      } else {
        if (clearedSelection !== state.selection) {
          $('prompt').value = ''; hideSlash(); state.images = [];
          if (delayHours) setSendTime();
        }
        restoreComposerReasoning();
        if (api.consumeDraft) {
          drafts.revision = null; drafts.recovery = null; drafts.recoveredTurnId = null;
          drafts.expected = composerExpected(null);
          drafts.snapshot = $('prompt').value || state.images.length ? null : composerSnapshot();
          drafts.images = []; drafts.dirty = false;
        }
        renderImages();
      }
    }
    if (sourceVisible()) restoreComposerReasoning();
    updateBusy();
    if (!api.moveDraft && options === state.options && selection === state.selection && originalDraft && drafts.target && JSON.stringify(originalDraft) !== JSON.stringify(drafts.target) && saveComposerDraft()) clearDraft(originalDraft);
    for (const queue of state.queues.values()) if (queue.machine === accessKey()) flushQueue(queue.thread.id).catch(threadErrorHandler(queue.thread.id));
    if (handedOff && sourceVisible() && sameConnection()) {
      const { target, turn } = handedOff;
      await openThread(target, true, true, { handoffTurn: turn }).catch(threadErrorHandler(target.id));
    }
  }
  return operation;
}
let titleVersion = 0;
function applyName(threadId, name) {
  if (typeof name === 'string' && name.trim()) applyNames(new Map([[threadId, name]]));
}
function applyNames(names) {
  titleVersion++;
  for (const [id, name] of names) {
    clearTitleRetry(id);
    state.names.set(id, name);
  }
  for (const thread of [...state.threads, ...state.pinnedThreads.values(), ...(state.thread ? [state.thread] : [])]) {
    if (names.has(thread.id)) thread.name = names.get(thread.id);
  }
  updateSidebarSnapshot(snapshot => {
    for (const row of [...snapshot.threads, ...snapshot.pinned]) if (names.has(row.id)) row.name = names.get(row.id).slice(0, 300);
  });
  if (state.thread && names.has(state.thread.id)) $('thread-title').textContent = displayedTitle(state.thread);
  renderThreads();
}
function clearTitleRetry(threadId) {
  clearTimeout(state.titleRetries.get(threadId)?.timer);
  state.titleRetries.delete(threadId);
  if (threadErrors.get(threadId)?.kind === 'title') clearScopedError(threadErrors, threadId);
}
function requestTitle(thread) {
  if (sessionLinks().index.has(thread.id) || !api.title || !state.connected || (!thread.needsTitlePrompt && !thread.preview?.trim()) || thread.name || state.names.has(thread.id) || state.titling.has(thread.id) || state.newThreads.has(thread.id) || state.archiving?.threadId === thread.id || Date.now() < (state.titleRetries.get(thread.id)?.after || 0)) return;
  const options = state.options;
  const operation = {};
  state.titling.set(thread.id, operation);
  const current = () => state.options === options && state.titling.get(thread.id) === operation;
  state.titleTask = state.titleTask.catch(() => {}).then(async () => {
    if (!current() || !state.connected || state.names.has(thread.id)) return;
    const previous = state.titleRetries.get(thread.id);
    let name, error, lookupPending = thread.needsTitlePrompt;
    try {
      let prompt = thread.preview;
      if (lookupPending) {
        const result = await rpc('thread/read', { threadId: thread.id, includeTurns: false, loadTitlePrompt: true });
        if (!current() || !state.connected || state.names.has(thread.id) || result.thread.name) return;
        if (result.thread.needsTitlePrompt) throw new Error('ZCode could not load the first message for the title.');
        prompt = result.titlePrompt;
        if (!prompt?.trim()) return clearTitleRetry(thread.id);
        lookupPending = false;
      }
      name = await api.title(thread.id, prompt.slice(0, 4000), previous?.alternate);
    }
    catch (failure) { error = failure; }
    if (!current() || !state.connected || state.names.has(thread.id)) return;
    if (!error && !name?.rejected) {
      if (name) {
        applyName(thread.id, name);
        trace('title.completed', { threadId: thread.id });
      }
      return;
    }
    const count = (previous?.count || 0) + 1;
    const retry = { count, alternate: error ? previous?.alternate : !previous?.alternate, after: !error && count > 2 ? Infinity : Date.now() + 60000 };
    clearTitleRetry(thread.id); state.titleRetries.set(thread.id, retry);
    if (count <= 2) retry.timer = setTimeout(() => {
      if (state.options === options && state.titleRetries.get(thread.id) === retry) requestTitle(thread);
    }, 60000);
    trace('title.failed', { threadId: thread.id, error: error?.message || 'Title language check failed.', count });
    if (error && (!lookupPending || !retry.timer) && !threadErrors.has(thread.id)) showError(error, { threadId: thread.id, kind: 'title' });
  }).finally(() => { if (current()) state.titling.delete(thread.id); });
}
function showThreadMenu(thread, x, y) {
  $('project-menu').hidden = true;
  state.contextThread = thread;
  const menu = $('thread-menu'); menu.hidden = false;
  $('recover-edit-drafts').hidden = !api.editDrafts || !supportsNativeEdit(thread);
  $('clone-conversation').disabled = !supports('thread/fork', threadProvider(thread)) || !state.connected || state.sending || state.commandBusy || state.loading;
  $('mark-unread').disabled = state.unread.has(queueKey(thread.id));
  $('archive-conversation').disabled = !canArchiveConversation(thread);
  $('archive-conversation').title = state.active.has(thread.id) || thread.status?.type === 'active' ? 'Stop the running task before archiving' : state.queues.get(queueKey(thread.id))?.messages.length || state.nativeQueues.get(thread.id)?.items.length ? 'Send or remove queued messages before archiving' : scheduledFor(thread.id).some(task => task.status === 'pending') ? 'Cancel scheduled messages before archiving' : '';
  menu.style.left = Math.max(0, Math.min(x, innerWidth - menu.offsetWidth)) + 'px';
  menu.style.top = Math.max(0, Math.min(y, innerHeight - menu.offsetHeight)) + 'px';
  $('clone-conversation').focus();
}
function canArchiveConversation(thread) {
  if (api.mobile && thread && !supports('thread/archive', threadProvider(thread))) return false;
  const key = queueKey(thread?.id);
  const queue = state.queues.get(key);
  return Boolean(thread?.id && state.connected && !state.connecting && !state.sending && !state.commandBusy && !state.loading && !state.pinning.has(thread.id) && !composerSends.has(key) && !state.active.has(thread.id) && thread.status?.type !== 'active' && !state.dispatching.has(key) && !queue?.messages.length && !queue?.saving && !state.nativeQueues.get(thread.id)?.items.length && !scheduledFor(thread?.id).some(task => task.status === 'pending'));
}
let archiveView, archiveUndo;
const restoringThreads = new Set();
function hideArchiveUndo() {
  clearTimeout(archiveUndo?.timer);
  archiveUndo = null;
  $('archive-toast').hidden = true;
}
function showArchiveUndo(thread) {
  hideArchiveUndo();
  archiveUndo = { thread, options: state.options, timer: setTimeout(hideArchiveUndo, 10000) };
  $('archive-toast').hidden = false;
}
async function restoreConversation(thread, options, button) {
  if (!state.connected || options !== state.options) throw new Error('Reconnect to the original machine to restore this conversation.');
  if (restoringThreads.has(thread.id)) return;
  restoringThreads.add(thread.id); button.disabled = true;
  try {
    await rpc('thread/unarchive', { threadId: thread.id, ...(thread.appOnly && { appOnly: true }) });
    if (options !== state.options) return;
    const group = activeHandoff(thread.id);
    if (group?.archived) saveHandoff(sessionLinks(), { ...group, archived: false });
    if (archiveUndo?.thread.id === thread.id) hideArchiveUndo();
    if (preferences.archivedThreads?.[accessKey()]) preferences.archivedThreads[accessKey()] = preferences.archivedThreads[accessKey()].filter(id => id !== thread.id);
    if (archiveView?.options === options) {
      archiveView.restored.add(thread.id);
      archiveView.rows.delete(thread.id);
      renderArchive();
    }
    await loadThreads();
  } finally { restoringThreads.delete(thread.id); button.disabled = false; }
}
function renderArchive() {
  const view = archiveView, term = $('archive-search').value.trim();
  const rows = [...view.rows.values()].filter(thread => !term || matchesTitleText([titleOf(thread), thread.cwd, thread.id].join(' '), term))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const list = $('archive-list');
  list.replaceChildren();
  for (const thread of rows.slice(0, view.limit)) {
    const row = document.createElement('div'), label = document.createElement('div');
    const title = document.createElement('strong'), detail = document.createElement('small');
    title.textContent = displayedTitle(thread);
    detail.textContent = [agentName(threadProvider(thread)), thread.cwd, thread.updatedAt && new Date(thread.updatedAt * 1000).toLocaleDateString()].filter(Boolean).join(' · ');
    label.append(title, detail);
    const restore = document.createElement('button');
    restore.className = 'subtle'; restore.textContent = 'Restore';
    restore.disabled = restoringThreads.has(thread.id);
    restore.onclick = () => restoreConversation(thread, view.options, restore).catch(error => {
      if (view === archiveView) $('archive-status').textContent = error.message;
    });
    row.append(label, restore); list.append(row);
  }
  $('archive-status').textContent = [view.loading ? 'Loading archive…' : !rows.length && !view.errors.length ? (term ? 'No matches' : 'No archived conversations') : '', ...view.errors].filter(Boolean).join(' · ');
  $('archive-more').hidden = rows.length <= view.limit;
}
async function openArchive() {
  const view = archiveView = { options: state.options, rows: new Map(), restored: new Set(), errors: [], loading: true, limit: 50 };
  $('archive-search').value = '';
  $('archive-dialog').showModal();
  renderArchive();
  const providers = (state.options?.agents || agents.available).filter(agent => agent.enabled !== false && agent.connected !== false);
  if (!state.connected) view.errors.push('Connect to a coding agent to view its archive.');
  else await Promise.all((providers.length ? providers : [{ id: selectedProvider() }]).map(async ({ id }) => {
    try {
      let cursor = null;
      const seen = new Set(), hidden = new Map();
      do {
        if (seen.has(cursor)) throw new Error('Archive pagination stalled. Reopen the archive.');
        seen.add(cursor);
        const page = await rpc('thread/list', { provider: id, archived: true, cursor });
        if (view !== archiveView || view.options !== state.options) return;
        for (const thread of page.hidden || []) hidden.set(thread.id, thread);
        for (const thread of page.data) {
          hidden.delete(thread.id);
          if (!view.restored.has(thread.id)) view.rows.set(thread.id, thread);
        }
        cursor = page.nextCursor;
        if (cursor && view.rows.size <= view.limit + page.data.length) renderArchive();
      } while (cursor);
      for (const [threadId, thread] of hidden) if (!view.restored.has(threadId)) view.rows.set(threadId, { ...thread, name: thread.name || thread.preview || threadId, appOnly: true });
    } catch (error) { view.errors.push(agentName(id) + ' · ' + error.message); }
  }));
  if (view !== archiveView) return;
  if (view.options !== state.options) return $('archive-dialog').close();
  view.loading = false; renderArchive();
}
$('open-archive').onclick = openArchive;
$('close-archive').onclick = () => $('archive-dialog').close();
$('archive-dialog').onclose = () => { archiveView = null; $('archive-list').replaceChildren(); };
$('archive-search').oninput = () => { archiveView.limit = 50; renderArchive(); };
$('archive-more').onclick = () => { archiveView.limit += 50; renderArchive(); };
$('undo-archive').onclick = () => restoreConversation(archiveUndo.thread, archiveUndo.options, $('undo-archive')).catch(showError);

async function archiveConversation(thread) {
  if (!canArchiveConversation(thread)) return;
  endWorkflow(thread.id);
  const operation = { threadId: thread.id, options: state.options };
  state.archiving = operation; state.commandBusy = true;
  $('thread-menu').hidden = true; updateBusy(); renderThreads();
  try {
    const result = await rpc('thread/archive', { threadId: thread.id });
    if (state.archiving !== operation || state.options !== operation.options) return;
    const group = activeHandoff(thread.id);
    if (group) saveHandoff(sessionLinks(), { ...group, archived: true });
    recentTimelines.delete(thread.id);
    if (state.historyView?.threadId === thread.id) state.historyView = null;
    state.titling.delete(thread.id); clearTitleRetry(thread.id);
    clearScopedError(threadErrors, thread.id);
    removeArchivedSidebarRows(new Set([thread.id]));
    if (canUseOffline()) writeOfflineHistory([accessKey(), thread.id], null).catch(error => trace('history.offline.cache.failed', { error: error.message }));
    state.owned.delete(thread.id); state.names.delete(thread.id);
    setCompletion(thread.id); state.writerConflicts.delete(queueKey(thread.id));
    setUnread(thread.id, false);
    if (state.thread?.id === thread.id) resetThread(); else renderThreads();
    showArchiveUndo(result?.appOnly ? { ...thread, appOnly: true } : thread);
    await loadThreads();
  } catch (error) { if (state.archiving === operation && state.options === operation.options) showError(error); }
  finally { if (state.archiving === operation) { state.archiving = null; state.commandBusy = false; updateBusy(); renderThreads(); } }
}
function holdRecoveredPrompt(editor) {
  const { target, recoveredTurnId: turnId } = drafts;
  if (!target || turnId !== editor.turnId || editorForTurn(target, turnId) !== editor || identityProvider(target.threadId) !== 'codex') return;
  if (drafts.dirty || drafts.autosave || drafts.snapshot?.text !== $('prompt').value || state.images.length !== drafts.images.length
    || state.images.some((image, index) => image !== drafts.images[index].image || image.url !== drafts.images[index].url)) return;
  // Keep the original recoverable on Cancel without displaying it in both editors.
  try {
    if (!api.consumeDraft(target, drafts.revision, turnId, drafts.recovery)) return;
    unconfirmedDrafts.set(pendingDraftKey(target.threadId, turnId), { target, turnId });
    editor.interruptedTurn = { id: turnId, status: 'interrupted' };
    cacheDraftIndicator(target, false);
    drafts.target = null;
    activateComposerDraft();
  } catch (error) { showError(error); }
}
function openMessageEdit(record) {
  const nativeEdit = supportsNativeEdit(state.thread);
  if (editSendState().blocked(record.turnId) || state.commandBusy || state.loading || state.offlineHistory === 'cached' || !record.turnId || state.items.get(record.item.id) !== record
    || (nativeEdit ? record.item.canEdit !== true || conversationReadOnly() : !state.connected)) return;
  const queue = state.queues.get(queueKey(state.thread.id));
  if (queue?.saving || queueLocked(queue)) { showError('Wait for the current message to finish sending before editing.'); return; }
  if (nativeEdit && state.nativeQueues.get(state.thread.id)?.items.length) { showError('Send or remove queued messages before editing.'); return; }
  if (state.messageEdit?.record === record || state.messageEdit?.uncertain) { $('edited-message').focus(); return true; }
  closeMessageEdit({ save: true, resumeQueue: false });
  endWorkflow(state.thread.id);
  const draftTarget = editorTarget('edit-message', state.thread, nativeEdit ? record.item.id : record.turnId);
  const content = record.item.content || [];
  const attachmentCount = nativeEdit ? record.item.attachmentCount || 0 : content.filter(part => part.type !== 'text' && part.type !== 'skill').length;
  const latestTurnId = state.active.get(state.thread.id) || observedTurns.get(queueKey(state.thread.id));
  state.messageEdit = { record, thread: state.thread, latestTurnId, turnId: record.turnId, itemId: record.item.id, content, attachmentCount, options: state.options, queue, draftTarget };
  if (!nativeEdit) holdRecoveredPrompt(state.messageEdit);
  if (queue) queue.editing = true;
  $('edit-message-error').textContent = ''; $('edit-message-error').hidden = true;
  const displayedText = userPromptText(record.item);
  const originalText = record.item.editText ?? displayedText;
  const savedText = editorText(draftTarget, originalText);
  $('edited-message').value = savedText === displayedText ? originalText : savedText;
  state.messageEdit.displayedText = displayedText;
  state.messageEdit.draftText = $('edited-message').value;
  renderMessageDraftStatus(draftTarget);
  $('edited-message-attachments').textContent = `${attachmentCount} attachment${attachmentCount === 1 ? '' : 's'} will be kept.`;
  $('edited-message-attachments').hidden = !attachmentCount;
  $('cancel-message-edit').textContent = 'Cancel';
  record.body.hidden = true;
  record.body.after($('edit-message-form'));
  $('edit-message-form').hidden = false;
  updateBusy();
  $('edited-message').focus();
  return true;
}
function scheduleMessageEditDraft() {
  const editor = state.messageEdit;
  if (!editor || resending() || editor.uncertain) return;
  clearTimeout(editor.draftTimer);
  editor.draftTimer = setTimeout(() => saveMessageEdit(true), composerAutosaveDelay);
}
function refreshDeferredMessageDraft(editor) {
  if (!editor.refreshDraft) return;
  try { refreshEditorDrafts(editorDrafts); } catch (error) { showError(error); }
}
function saveMessageEdit(deferred = false, force = false) {
  const editor = state.messageEdit;
  if (!editor || resending() || editor.uncertain) return;
  clearTimeout(editor.draftTimer); editor.draftTimer = null;
  const pending = editor.autosave;
  if (deferred && pending) return;
  const target = editor.draftTarget, key = editorDraftKey(target), draft = editorDrafts.get(key);
  const text = $('edited-message').value;
  if (!force && !pending && !draft?.unsaved && text === editor.draftText) {
    if (deferred) refreshDeferredMessageDraft(editor);
    return;
  }
  if (deferred && api.autosaveDraft) {
    const id = editor.autosave = crypto.randomUUID();
    return api.autosaveDraft(target, { text }, draft?.expected, id).then(() => {
      if (editor.autosave !== id) return;
      editor.autosave = null;
      editor.draftText = text;
      editorDrafts.set(key, { fallback: draft?.fallback ?? text, expected: { text } });
      renderMessageDraftStatus(target);
      if ($('edited-message').value !== text) {
        if (!editor.draftTimer) scheduleMessageEditDraft();
      } else refreshDeferredMessageDraft(editor);
    }, error => {
      if (editor.autosave !== id) return;
      editor.autosave = null;
      editorDrafts.set(key, { ...draft, unsaved: { target, text: $('edited-message').value, error: error.message } });
      renderMessageDraftStatus(target);
    });
  }
  editor.autosave = null;
  if (saveEditorDraft(target, text, {}, pending ?? undefined)) editor.draftText = text;
  renderMessageDraftStatus(target);
}
function renderMessageDraftStatus(target) {
  const notice = $('edit-message-draft-status');
  const unsaved = editorDrafts.get(editorDraftKey(target))?.unsaved;
  notice.textContent = unsaved ? `Draft kept in this window. Could not save it to disk. ${unsaved.error}` : '';
  notice.hidden = !unsaved;
}
function closeMessageEdit({ save = false, focus = false, resumeQueue = true } = {}) {
  const target = state.messageEdit;
  if (!target) return;
  if (save) saveMessageEdit();
  clearTimeout(target.draftTimer); target.autosave = null;
  state.messageEdit = null;
  if (target.interruptedTurn && composerSends.get(queueKey(target.thread.id))?.edit !== target) {
    settleSentDraft(target.thread.id, target.interruptedTurn);
  }
  $('edit-message-form').hidden = true;
  $('edit-message-form').remove();
  target.record.body.hidden = false;
  if (focus) target.record.label.querySelector('.edit-message')?.focus({ preventScroll: true });
  if (target.queue) {
    target.queue.editing = false;
    if (resumeQueue) queueMicrotask(() => { if (target.options === state.options && state.connected && !state.commandBusy) flushQueue(target.thread.id).catch(threadErrorHandler(target.thread.id)); });
  }
}
function staleEditError(target) {
  target.stale = true;
  if (state.messageEdit === target) $('cancel-message-edit').textContent = 'Close & keep draft';
  return new Error('The conversation changed. Close and reopen the editor before resending.');
}
async function stopReplyForEdit(operation) {
  const { thread, latestTurnId } = operation.edit;
  let timer;
  try {
    await new Promise((resolve, reject) => {
      operation.stop = { resolve, reject };
      timer = setTimeout(() => reject(new Error('Could not confirm the reply stopped. Check the conversation and try again.')), 15000);
      rpc('turn/interrupt', { threadId: thread.id, turnId: latestTurnId }).catch(reject);
    });
  } finally {
    clearTimeout(timer);
    delete operation.stop;
  }
}
function nativeEditPredecessor(threadId, previousTurnId) {
  const parts = activeHandoff(threadId)?.parts;
  if (!previousTurnId || previousTurnId !== parts?.at(-2)?.through) return previousTurnId;
  return parts.findLast(part => part.id === threadId && part.through)?.through;
}
async function checkRevertedEdits(queue, recovery, page, { selection = state.selection, retry } = {}) {
  const threadId = queue.thread.id;
  const current = () => state.connected && state.queues.get(queue.key) === queue &&
    (retry ? pendingQueueRetry(queue) === retry && queue.machine === accessKey() : selection === state.selection && !composerSends.has(queue.key));
  if (!current()) return;
  const params = { threadId, sortDirection: 'desc', itemsView: 'full' };
  const stillPending = message => message.pendingRevert && queue.messages.includes(message);
  const onHistoryError = error => { if (current() && recovery.some(stillPending)) throw error; };
  page ??= await rpc('thread/turns/list', { ...params, limit: initialTurnLimit }).catch(onHistoryError);
  if (!page || !current()) return;
  let turns = page.data, cursor = page.nextCursor;
  const pending = recovery.filter(stillPending);
  if (cursor && pending.some(({ pendingRevert }) => !turns.some(turn => turn.id === pendingRevert.turnId || turn.id === pendingRevert.previousTurnId))) {
    // Include the prompt immediately after the boundary, even across pages.
    const older = await rpc('thread/turns/list', { ...params, cursor, limit: olderTurnLimit }, false, undefined, { messagesOnly: true }).catch(onHistoryError);
    if (!older || !current()) return;
    turns = turns.concat(older.data);
    cursor = older.nextCursor;
  }
  for (const message of pending) {
    if (!current()) return;
    if (!queue.messages.includes(message)) continue;
    if (retry && (composerSends.has(queue.key) || queue.saving)) return 'deferred';
    verifiedReverts.delete(message);
    if (state.queueEdit?.message === message) { state.queueEdit.recheck = true; continue; }
    const { turnId } = message.pendingRevert;
    const previousTurnId = nativeEditPredecessor(threadId, message.pendingRevert.previousTurnId);
    const boundary = previousTurnId ? turns.findIndex(turn => turn.id === previousTurnId) : cursor ? -1 : turns.length;
    if (turns.some(turn => turn.id === turnId)) {
      const target = editorTarget('edit-message', queue.thread, turnId);
      if (api.draft?.(target)?.text?.trim() === message.text) await removeQueuedMessage(queue, message);
      else showError('The original message is still in history. Copy the queued edit before removing it.', { threadId });
    } else if (boundary === 0) {
      verifiedReverts.add(message);
      renderQueue();
    } else {
      const replacement = turns[boundary - 1], prompt = historyPrompt(replacement);
      if (prompt && message.input.every(part => part.type === 'text') && prompt.content?.every(part => part.type === 'text') &&
          matchesDraftPrompt({ text: userPromptText({ content: message.input }) }, replacement, prompt)) {
        await removeQueuedMessage(queue, message);
      } else showError('Could not verify the edited message. Check history before removing the paused copy.', { threadId });
    }
  }
  return current();
}
async function resendMessage(target, text) {
  if (!target || target.uncertain || target.stale || composerSending() || state.commandBusy || state.loading || target.options !== state.options || target.thread.id !== state.thread?.id) return;
  const expected = editorDrafts.get(editorDraftKey(target.draftTarget))?.expected;
  const thread = target.thread; const machine = accessKey(); const key = queueKey(thread.id);
  const nativeEdit = supportsNativeEdit(thread);
  const interrupt = canInterruptForEdit();
  if (conversationReadOnly() || state.dispatching.has(key) || !interrupt && (turnBlocksSend(thread.id) || composerTurnRunning())) return;
  const checkLatest = () => {
    if ((state.active.get(thread.id) || observedTurns.get(key)) !== target.latestTurnId) throw staleEditError(target);
  };
  const operation = { edit: target };
  composerSends.set(key, operation); updateBusy();
  const current = () => composerSends.get(key) === operation && state.options === target.options && state.connected;
  const refreshEditedThread = async updated => {
    const pendingKey = pendingDraftKey(thread.id, target.turnId, machine);
    const pending = target.interruptedTurn && unconfirmedDrafts.get(pendingKey);
    if (pending) {
      api.settleDraft(pending.target, target.turnId, 'confirm');
      unconfirmedDrafts.delete(pendingKey);
      delete target.interruptedTurn;
    }
    clearDraft(target.draftTarget, expected);
    recentTimelines.delete(thread.id);
    if (state.thread?.id !== thread.id) return;
    if (state.messageEdit === target) closeMessageEdit();
    await openThread(updated, true);
  };
  let lock, queue, reverted = false, editAccepted = false;
  $('edit-message-error').textContent = ''; $('edit-message-error').hidden = true;
  try {
    if (!state.connected) throw new Error('Connect to a coding agent before resending.');
    const message = { draftId: crypto.randomUUID(), text, images: [], input: [...(text ? [{ type: 'text', text, text_elements: [] }] : []), ...target.content.filter(part => !['text', 'skill'].includes(part.type)), ...skillInputs(text, [], thread.cwd, target.content.filter(part => part.type === 'skill'))], access: policy(), mode: modes.plan ? 'plan' : 'default', ...composerModelSettings(), machine, thread };
    if (target.record.item.handoffSuffix) message.input = appendHandoff(message.input, target.record.item.handoffSuffix);
    if (thread.historyMode === 'legacy' || thread.ephemeral) throw new Error(`This conversation uses a history format that ${agentName()} cannot edit in place.`);
    const validateEdit = () => {
      checkLatest();
      if (conversationReadOnly(thread)) throw new Error('This conversation is now read-only.');
      if (nativeEdit && state.nativeQueues.get(thread.id)?.items.length) throw new Error('Send or remove queued messages before editing.');
      if (modelUnavailable(message.model, threadProvider(thread))) throw new Error('Selected model is unavailable. Reconnect or select another model before resending.');
      return turnSettings(message);
    };
    const initialSettings = validateEdit();
    if (!nativeEdit) {
      const turnIds = [...(state.historyView?.turns.keys() || [])];
      const index = turnIds.indexOf(target.turnId);
      let previousTurnId = index > 0 ? turnIds[index - 1] : undefined;
      if (index === 0 && state.turnCursor) {
        const older = await readTimelinePage({ threadId: thread.id, cursor: state.turnCursor, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
        if (!current()) return;
        previousTurnId = older.data[0]?.id;
      }
      message.pendingRevert = { turnId: target.turnId, previousTurnId: nativeEditPredecessor(thread.id, previousTurnId) };
    }
    lock = await api.editLock(thread.id);
    if (!current()) return;
    const mobileEdit = api.mobile ? { settings: initialSettings, token: lock } : undefined;
    if (mobileEdit) api.validateResend({ ...initialSettings, input: message.input }, lock);
    if (interrupt && state.active.has(thread.id)) {
      validateEdit();
      await stopReplyForEdit(operation);
      if (!current()) return;
    }
    await ensureWritable(thread.id);
    if (!current()) return;
    checkLatest();
    if (state.active.has(thread.id)) throw new Error('Stop the running task before editing earlier messages.');
    queue = state.queues.get(key);
    if (queue?.messages.length) await pauseQueue(queue, 'history-edit');
    if (!current()) return;
    const settings = validateEdit();
    if (turnBlocksSend(thread.id)) throw new Error('Stop the running task before editing earlier messages.');
    if (nativeEdit) {
      const result = await rpc('thread/edit', { ...settings, beforeTurnId: target.turnId, itemId: target.itemId, input: message.input }, false, undefined, mobileEdit ? { editToken: lock } : restartContext(message));
      editAccepted = true;
      if (!current()) return;
      await refreshEditedThread(result.thread);
      if (current() && result.turn?.error?.message) showError(result.turn.error.message, { threadId: thread.id });
      return;
    }
    operation.message = message;
    queue = await enqueueMessage(message, true, true);
    operation.queue = queue;
    if (!current()) return;
    let result;
    try {
      validateEdit();
      if (turnBlocksSend(thread.id)) throw new Error('A turn started while the edit was being saved.');
      result = await rpc('thread/revert', { threadId: thread.id, beforeTurnId: target.turnId }, true, undefined, api.mobile ? { editToken: lock } : undefined);
    } catch (error) {
      if (error.deliveryUnknown || /timed out|did not respond|disconnected|connection changed/i.test(error.message)) {
        target.uncertain = true;
        if (state.messageEdit === target) {
          target.queue = queue;
          queue.editing = true;
          $('cancel-message-edit').textContent = 'Check history';
        }
        throw new Error(`History change was not confirmed. Your edit is in the paused queue. Check history before retrying. ${error.message}`);
      }
      if (current()) await removeQueuedMessage(queue, message);
      throw error;
    }
    reverted = true;
    trace('edit.reverted', { machine, threadId: thread.id, turnId: target.turnId });
    if (!current()) return;
    await refreshEditedThread(result.thread);
    if (!current()) return;
    if (turnBlocksSend(thread.id)) throw new Error('A turn started while the edit was being saved.');
    setTimelineFollowing(true);
    await submitMessage(message, false, true, undefined, mobileEdit);
    await removeQueuedMessage(queue, message);
  } catch (error) {
    trace('edit.failed', { machine, threadId: thread.id, error: error.message });
    if (composerSends.get(key) === operation && state.options === target.options) {
      if (nativeEdit && !editAccepted && (error.sendUnconfirmed || /Edit may have been submitted; check conversation history before retrying\./.test(error.message))) {
        target.uncertain = true;
        if (state.messageEdit === target) $('cancel-message-edit').textContent = 'Check history';
      }
      const message = editAccepted ? `The edit was sent, but the conversation could not reload. ${error.message}` : reverted ? `Edited message was not confirmed; its draft is saved in this conversation's paused queue. Check history before retrying. ${error.message}` : error.message || String(error);
      if (state.messageEdit === target) { $('edit-message-error').textContent = message; $('edit-message-error').hidden = false; }
      else showError(message, { threadId: thread.id });
    }
  } finally {
    if (lock) await api.editLock(thread.id, lock).catch(error => trace('edit.unlock.failed', { threadId: thread.id, error: error.message }));
    if (composerSends.get(key) === operation) {
      composerSends.delete(key); updateBusy();
      if (operation.message?.pendingRevert && queue?.messages.includes(operation.message) && state.messageEdit !== target &&
          state.connected && target.options === state.options && state.thread?.id === thread.id) {
        checkRevertedEdits(queue, [operation.message]).catch(threadErrorHandler(thread.id));
      }
      if (target.interruptedTurn && state.messageEdit !== target && target.options === state.options) settleSentDraft(thread.id, target.interruptedTurn);
      if (target.options === state.options && target.queue && !target.queue.paused) flushQueue(thread.id).catch(threadErrorHandler(thread.id));
    }
  }
}
async function cloneConversation(source) {
  if (!source || !state.connected || state.sending || state.commandBusy || state.loading) return;
  const options = state.options; const selection = state.selection;
  const mode = source.id === state.thread?.id ? modes.plan : modes.threads.get(source.id) || false;
  const operation = {}; state.branching = operation;
  const current = () => state.branching === operation && state.options === options && state.connected;
  state.commandBusy = true; hideSlash(); updateBusy();
  try {
    const result = await rpc('thread/fork', { threadId: source.id, excludeTurns: true, deferGoalContinuation: true, ...(threadProvider(source) === 'codex' && { serviceTier: null }), ...policy() });
    if (!current()) return;
    const fork = result.thread;
    const name = titleOf(source).slice(0, 110) + ' (copy)';
    fork.name = name;
    state.owned.add(fork.id); modes.threads.set(fork.id, mode); state.threads.unshift(fork); renderThreads();
    await rpc('thread/name/set', { threadId: fork.id, name });
    if (!current()) return;
    applyName(fork.id, name);
    if (source.projectId && fork.projectId !== source.projectId) {
      await rpc('thread/metadata/update', { threadId: fork.id, projectId: source.projectId });
      if (!current()) return;
      fork.projectId = source.projectId;
    }
    if (selection === state.selection) await openThread(fork, true);
    return fork;
  } catch (error) { if (current()) showError(error); }
  finally { if (state.branching === operation) { state.branching = null; state.commandBusy = false; updateBusy(); } }
}
function openRename() {
  if (!state.contextThread) return;
  state.renaming = { thread: state.contextThread, machine: accessKey() };
  $('conversation-name').value = titleOf(state.contextThread);
  $('rename-dialog').showModal(); $('conversation-name').select();
}
const reasoningKey = (machine, provider, threadId) => 'reasoning:' + JSON.stringify([machine, provider, threadId ?? null]);
const modelReasoningKey = (machine, provider, model) => 'model-reasoning:' + JSON.stringify([machine, provider, model]);
function savedModelReasoning(machine, provider, model) {
  return localStorage.getItem(modelReasoningKey(machine, provider, model)) ?? localStorage.getItem(reasoningKey(machine, provider));
}
function composerReasoningModel(provider, selection) {
  return state.models.find(model => model.model === selection)
    ?? (selection === defaultModelFor(provider) ? state.models.find(model => model.isDefault && (model.provider || identityProvider(model.model)) === provider) : undefined);
}
function modelSupportsEffort(model, effort) {
  return model?.supportedReasoningEfforts?.some(entry => entry.reasoningEffort === effort) ?? false;
}
function speedTiers(model) {
  return model?.serviceTiers ?? (model?.additionalSpeedTiers || []).map(id => ({ id, name: id === 'fast' ? 'Fast' : id }));
}
function updateSpeed(model) {
  const control = $('speed'), previous = control.value;
  const tiers = speedTiers(model);
  const options = [new Option('Normal', 'default')];
  for (const tier of tiers) {
    if (!tier.id || tier.id === 'default') continue;
    const option = new Option(tier.name || tier.id, tier.id);
    option.title = tier.description || '';
    options.push(option);
  }
  control.replaceChildren(...options);
  control.hidden = options.length === 1;
  if (options.some(option => option.value === previous)) control.value = previous;
}
function composerModelSettings() {
  const model = $('model').value, settings = { model, effort: $('effort').value };
  if (selectedProvider() === 'codex') {
    settings.speed = $('speed').value || 'default';
    const catalog = composerReasoningModel('codex', model);
    if (catalog?.additionalSpeedTiers && !catalog.serviceTiers) settings.legacySpeed = true;
  }
  return settings;
}
function rememberReasoning(key, effort) {
  try { localStorage.setItem(key, effort); }
  catch (error) { trace('reasoning.save.failed', { error: error.message }); }
}
function restoreComposerReasoning() {
  if ((reasoning.draftBase === null && reasoning.draftEffort === null) || composerSending() || $('prompt').value || state.images.length) return;
  updateEfforts({ draftEffort: null });
}
function updateEfforts({ preferred, draftEffort, preserveDraft = false } = {}) {
  const control = $('effort');
  const provider = selectedProvider();
  const machine = accessKey();
  const scope = reasoningKey(machine, provider, state.thread?.id);
  const sameScope = reasoning.scope === scope;
  let previous = control.value;
  if (!sameScope) {
    if (reasoning.scope !== null) reasoning.choices.set(reasoning.scope, reasoning.draftBase ?? previous);
    reasoning.scope = scope;
    previous = reasoning.choices.get(scope) ?? '';
    reasoning.draftBase = null;
    reasoning.draftEffort = null;
  }
  const selectedModel = $('model').value;
  const model = composerReasoningModel(provider, selectedModel);
  updateSpeed(provider === 'codex' ? model : null);
  const modelId = model?.model ?? selectedModel;
  const sameModel = sameScope && reasoning.model === modelId;
  reasoning.model = modelId;
  const saved = state.thread ? localStorage.getItem(scope) : savedModelReasoning(machine, provider, modelId);
  const unavailable = modelUnavailable();
  const efforts = ['', ...(model?.supportedReasoningEfforts || []).map(entry => entry.reasoningEffort)];
  const supported = effort => typeof effort === 'string' && (unavailable || efforts.includes(effort));
  let choice;
  if (state.thread) {
    const base = reasoning.draftBase ?? previous;
    const hasDraft = Boolean($('prompt').value || state.images.length || composerSending() && reasoning.draftBase !== null);
    const current = sameScope && preferred == null && hasDraft ? previous : undefined;
    choice = [draftEffort, current, saved, preferred, base].find(supported) ?? '';
    reasoning.draftBase = hasDraft && (typeof draftEffort === 'string' || reasoning.draftBase !== null) ? base : null;
  } else {
    if (draftEffort !== undefined) reasoning.draftEffort = draftEffort;
    else if (!sameModel && !preserveDraft) reasoning.draftEffort = null;
    choice = [reasoning.draftEffort, saved].find(supported) ?? '';
  }
  if (!efforts.includes(choice)) efforts.push(choice);
  control.replaceChildren(...efforts.map(effort => new Option(effort || 'Default reasoning', effort)));
  control.value = choice;
}
async function connect(options) {
  if (state.connecting || state.recovering) return;
  if (state.connected && !machineSettingsChanged(options)) {
    if (settingsBusy(options)) { showError('Finish or stop affected tasks before changing these settings.'); return; }
    const changed = changedProviders(options).length > 0;
    saveComposerDraft();
    const current = state.options; state.recovering = true;
    try {
      const result = await api.connect(options);
      if (state.options !== current) return;
      if (result?.options) Object.assign(state.options, result.options);
      state.connected = result?.connected ?? result?.options?.agents?.some(agent => agent.connected !== false && agent.enabled !== false && agent.available !== false) ?? state.connected;
      if (!state.connected) resetThreadListRequests(true);
      if (changed && state.connected) {
        await refreshAgentCatalogs();
        loadNewChatHistory().catch(showError);
        if (result?.reconnected?.length) await refreshProjects();
      } else renderModels();
      fillSettings(state.options); $('settings-error').textContent = ''; $('settings-dialog').close();
      status(state.connected ? connectedStatus() : 'Agents disabled');
    } catch (error) { if (state.options === current) { $('settings-error').textContent = error.message; showError(error); } }
    finally { state.recovering = false; updateBusy(); }
    return;
  }
  if (connectionBusy()) { showError('Finish or stop running tasks before changing the connection.'); return; }
  saveComposerDraft();
  state.connecting = true; status('Connecting…'); updateBusy();
  let connected = true, continuations;
  try {
    const result = await api.connect(options);
    options = result?.options || options;
    continuations = result?.continuations;
    connected = result?.connected ?? options.agents?.some(agent => agent.connected !== false && agent.enabled !== false && agent.available !== false) ?? true;
  }
  catch (error) {
    state.connecting = false; status(state.connected ? connectedStatus() : canUseOffline() ? 'Offline' : 'Not connected');
    $('settings-error').textContent = error.message;
    if (!state.connected && !canUseOffline() && !api.mobile && machineView?.current() !== false && !$('settings-dialog').open) $('settings-dialog').showModal();
    if (!state.connected && canUseOffline() && !state.thread && !$('prompt').value && !state.images.length) await openSavedThread();
    showError(error); return;
  }
  const offlineThread = !state.connected && canUseOffline() ? state.thread : null;
  const previousMachine = accessKey();
  flushPinCacheSave();
  saveComposerDraft();
  drafts.target = null; drafts.suspended = true;
  clearQueueDrag(false);
  clearThreadDrag();
  clearProjectDrag(); $('project-menu').hidden = true;
  if (!api.mobile) pauseQueues();
  for (const id of workflows.keys()) endWorkflow(id);
  workflowResults.clear();
  unconfirmedDrafts.clear();
  state.connected = false;
  state.nativeQueues.clear();
  threadErrors.clear(); providerErrors.clear(); draftErrors.clear(); displayError();
  state.options = options;
  // A phone reconnects whenever its app is opened again, so there even a chat without saved messages stays open.
  const keepOffline = Boolean(offlineThread) && previousMachine === accessKey() && (state.offlineHistory === 'cached' || Boolean(api.mobile));
  if (!api.mobile && previousMachine !== accessKey()) {
    machineView?.forget();
    state.queues.clear();
    try {
      Object.assign(preferences, await api.preferences());
      await restoreQueues();
    } catch (error) { showError(error); }
    await refreshSchedules().catch(showError);
  }
  newChatHistory.clear();
  recentTimelines.clear();
  if (!keepOffline) state.historyView = null;
  conversationSync.ownership.clear(); conversationSync.historyEnabled = false;
  usage.generation++; usage.threads.clear(); usage.totals.clear(); usage.totalReads.clear(); usage.account = null; usage.reading = null; usage.updatedAt = 0; usage.error = null;
  state.commandBusy = false; state.branching = null; state.archiving = null;
  projects.generation++; projects.data = []; projects.catalogFresh = false; projects.selected = null; projects.expanded.clear(); projects.cursors.clear();
  restoreSidebar();
  $('project-dialog').close(); state.projectDraft = null; $('move-project-dialog').close(); $('project-view-dialog').close();
  state.owned.clear(); state.resuming.clear();
  for (const threadId of state.titleRetries.keys()) clearTitleRetry(threadId);
  state.names.clear(); state.titling.clear(); state.newThreads.clear();
  slash.generation++; slash.skills = []; slash.cwd = null; slash.loading = false; modes.catalog = []; modes.threads.clear(); state.models = [];
  $('edit-queue-dialog').close();
  closeScheduledEditor();
  $('thread-menu').hidden = true; $('rename-dialog').close(); closeMessageEdit({ save: true });
  restoreAccess();
  restoreUnread();
  state.threads = [];
  state.pinnedIds.clear();
  state.pinnedThreads.clear();
  state.failedPins.clear();
  state.pinning.clear();
  state.threadCursor = null;
  state.threadQuery = null;
  state.threadSearch = null;
  state.threadCoverage = new Map();
  resetThreadListRequests();
  state.folderGeneration++;
  $('folder-dialog').close();
  state.active.clear(); activeStarts.clear(); peerTurns.clear(); mobileTurnsAwaitingId.clear(); compacting.clear(); interruptions.clear();
  state.finished.clear();
  state.requests.clear();
  connectionLabels();
  $('workspace').value = isLocal() ? options.localCwd : options.cwd;
  if (!keepOffline) resetThread();
  status('Connecting…');
  renderRequests();
  $('settings-error').textContent = '';
  let selection = state.selection;
  try {
    state.connected = connected;
    if (!connected) { $('settings-dialog').close(); renderModels(); return; }
    $('settings-dialog').close();
    if (!keepOffline) resetThread();
    reportProviderErrors(options.agents?.filter(agent => agent.error).map(agent => ({ provider: agent.id, message: agent.error })), 'connection');
    selection = state.selection;
    status(connectedStatus());
    refreshUsage();
    await refreshAgentCatalogs();
    try { state.pinnedIds = new Set(await api.pins()); }
    catch (error) {
      state.pinnedIds = new Set(state.sidebarPreview?.pinned.map(thread => thread.id));
      showError(error);
    }
    await loadProjects().catch(showError);
    await restoreStartupProject();
    loadNewChatHistory().catch(showError);
    await loadThreads();
  } catch (error) {
    if (!state.connected) {
      status('Connection failed');
      $('settings-error').textContent = error.message;
      if (!$('settings-dialog').open) $('settings-dialog').showModal();
    }
    showError(error);
  } finally {
    drafts.suspended = false;
    if (api.mobile && keepOffline && state.thread?.id === offlineThread.id) {
      const written = $('prompt').value;
      activateComposerDraft();
      if ($('prompt').value !== written) { $('prompt').value = written; saveComposerDraft(); }
    }
    if (state.connected && state.selection === selection) {
      try { await restoreLastDraft(previousMachine === accessKey() ? offlineThread : null); }
      catch (error) { showError(`Could not reopen conversation: ${error.message}`); }
    }
    activateComposerDraft();
    state.connecting = false; status(state.connected ? connectedStatus() : connected ? 'Not connected' : 'Agents disabled');
    refreshAutomaticNewChatModel();
    if (state.connected) saveRecentChats();
    resumeInterruptedRuns(continuations);
    if (api.mobile && state.connected) {
      updateWorkflowActivity();
      for (const queue of state.queues.values()) {
        if (queue.machine === accessKey()) flushQueue(queue.thread.id).catch(threadErrorHandler(queue.thread.id));
      }
    }
  }
}
const streamedItems = new Map();
const streamReads = new Map();
let streamFrame = null;
function applyVersionedStream(item, { method, params }) {
  if (!item || item.historyEpoch !== params.historyEpoch || !Number.isSafeInteger(item.historySequence)) return null;
  if (item.historySequence >= params.historySequence) return item;
  if (item.historySequence < params.baseSequence || item.historySequence > params.previousSequence) return null;
  const reasoning = method === 'item/reasoning/summaryTextDelta';
  const command = method === 'item/commandExecution/outputDelta';
  const field = command ? 'aggregatedOutput' : reasoning ? 'summary' : 'text';
  if (item.type !== (command ? 'commandExecution' : reasoning ? 'reasoning' : 'agentMessage')) return null;
  const index = params.summaryIndex || 0;
  const text = reasoning ? item.summary?.[index] : item[field];
  if (typeof text !== 'string' || text.length !== params.offset) return null;
  const updated = { ...item, historySequence: params.historySequence };
  if (reasoning) { updated.summary = [...item.summary]; updated.summary[index] = text + params.delta; }
  else updated[field] = text + params.delta;
  return updated;
}
function recoverVersionedStream(message) {
  const { threadId, turnId, itemId } = message.params;
  const current = read => read && read.options === state.options && read.selection === state.selection && threadId === state.thread?.id;
  const pending = streamReads.get(itemId);
  if (current(pending)) { pending.events.push(message); return; }
  const read = { options: state.options, selection: state.selection, events: [message] };
  streamReads.set(itemId, read);
  const valid = () => current(read) && streamReads.get(itemId) === read;
  const recover = async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await rpc('thread/items/read', { threadId, turnId, itemIds: [itemId] });
      if (!valid()) return;
      let item = result.data?.find(entry => entry.turnId === turnId && entry.item?.id === itemId)?.item;
      if (!item) return;
      const existing = state.items.get(itemId)?.item;
      if (existing && existing.historyEpoch === item.historyEpoch && existing.historySequence > item.historySequence) item = existing;
      for (const event of read.events) {
        if (event.params.historyEpoch !== item.historyEpoch) continue;
        item = applyVersionedStream(item, event);
        if (!item) break;
      }
      if (!item) continue;
      renderItem(item, false, turnId);
      if (state.finished.has(turnId)) cacheOfflineHistory(state.thread);
      scrollToBottom();
      streamReads.delete(itemId);
      return;
    }
    throw new Error('Could not reload the streamed output. Reopen the conversation to refresh its history.');
  };
  recover().catch(error => { if (valid()) threadErrorHandler(threadId)(error); }).finally(() => {
    if (streamReads.get(itemId) === read) streamReads.delete(itemId);
  });
}
function flushStreamedItems() {
  if (streamFrame !== null) cancelAnimationFrame(streamFrame);
  streamFrame = null;
  if (!streamedItems.size) return;
  const updates = [...streamedItems.values()]; streamedItems.clear();
  if (timelineView.following && !state.loading && !timelineAtBottom()) setTimelineFollowing(false);
  for (const { options, selection, threadId, turnId, item } of updates) {
    if (state.options === options && state.selection === selection && state.thread?.id === threadId) renderItem(item, false, turnId, $('messages'), false, true);
  }
  scrollToBottom();
}
function handleNotification(message, reconciledRetry) {
  if (message.machine && message.machine !== accessKey()) return;
  if (message.method === 'android/companion/status') {
    if ($('settings-dialog').open) refreshAndroidCompanionIssue().catch(showError);
    return;
  }
  if (message.method === 'scheduler/updated') { refreshSchedules().catch(showError); return; }
  if (message.method === 'conversations/synced') { refreshConversationSync().catch(showError); return; }
  const { method, params = {}, id } = message;
  if (method === 'thread/search/titles') {
    const request = pendingThreadSearch;
    if (!request || request.needsRefresh || params.searchPreview !== request.generation || request.generation !== state.listGeneration || request.term !== $('search').value.trim().toLowerCase() || !Array.isArray(params.threads)) return;
    let matched = false;
    for (const thread of params.threads) {
      if (!thread?.id || !matchesThreadTitle(thread, request.term)) continue;
      const previous = request.titles.get(thread.id);
      if (previous && JSON.stringify(previous) === JSON.stringify(thread)) continue;
      request.titles.set(thread.id, thread);
      matched = true;
    }
    if (matched) renderThreads();
    return;
  }
  if (method === 'provider/queue/updated') {
    if (params.queue?.items?.length) state.nativeQueues.set(params.threadId, params.queue);
    else if (state.nativeQueues.delete(params.threadId)) {
      const queue = state.queues.get(queueKey(params.threadId));
      if ((pendingQueueRetry(queue)?.message || queue?.messages[0])?.workflowShortcut) flushQueue(params.threadId).catch(threadErrorHandler(params.threadId));
    }
    if (state.thread?.id === params.threadId) { renderQueue(); updateMessageEdits(); }
    return;
  }
  if (['item/started', 'item/completed'].includes(method) && params.item?.type === 'contextCompaction') {
    const current = !state.finished.has(params.turnId) && (!state.active.has(params.threadId) || state.active.get(params.threadId) === params.turnId);
    if (method === 'item/started' && (params.item.origin === 'manual' || current)) compacting.set(params.threadId, { itemId: params.item.id, turnId: params.turnId });
    else if (method === 'item/completed' && compacting.get(params.threadId)?.itemId === params.item.id) finishCompaction(params.threadId, params.turnId);
    updateBusy();
  }
  if (method === 'thread/compacted') { finishCompaction(params.threadId, params.turnId); updateBusy(); return; }
  if (method === 'providers/updated') {
    if (!state.options) return;
    state.options.agents = params.agents;
    resumeInterruptedRuns();
    const changed = new Set([...(params.reconnected || []), ...(params.reconfigured || [])]);
    for (const provider of changed) invalidateProviderConversationUsage(provider);
    for (const agent of params.agents) {
      if (agent.enabled === false || changed.has(agent.id)) providerErrors.delete(agent.id);
      else if (!agent.error) clearProviderError(agent.id, 'connection');
    }
    const errors = params.agents.filter(agent => agent.error).map(agent => ({ provider: agent.id, message: agent.error }));
    reportProviderErrors(errors, 'connection');
    renderScopedError();
    syncComposerAgent(); updateBusy();
    if (state.thread && changed.has(threadProvider(state.thread))) {
      if (params.reconnected?.includes(threadProvider(state.thread))) refreshReopenedDrafts(state.thread.id);
      if ($('conversation-usage-tooltip').matches(':popover-open')) void readConversationUsage(state.thread.id);
      retryPendingPrompts();
    }
    if (params.reconnected?.length && !params.reconfigured?.length) return refreshAgentCatalogs().then(refreshProjects).catch(showError);
    return;
  }
  const streaming = ['item/agentMessage/delta', 'item/plan/delta', 'item/commandExecution/outputDelta', 'item/reasoning/summaryTextDelta'].includes(method);
  if (!streaming && state.thread && params.threadId === state.thread.id) {
    if (['item/started', 'item/completed', 'turn/started', 'turn/completed'].includes(method)) flushStreamedItems();
    if (timelineView.following && !state.loading && !timelineAtBottom()) setTimelineFollowing(false);
  }
  const retryTurnId = threadErrors.get(params.threadId)?.retryTurnId;
  const progress = ['turn/completed', 'item/agentMessage/delta', 'item/plan/delta', 'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded', 'item/reasoning/textDelta'].includes(method)
    || method === 'item/started' && params.item?.type && params.item.type !== 'userMessage'
    || method === 'item/completed' && ['agentMessage', 'reasoning', 'plan'].includes(params.item?.type);
  if (retryTurnId && retryTurnId === (params.turnId || params.turn?.id) && progress) clearScopedError(threadErrors, params.threadId);
  if (method === 'thread/tokenUsage/updated') {
    if (state.connected && typeof params.threadId === 'string' && params.tokenUsage) {
      usage.threads.set(params.threadId, params.tokenUsage);
      rememberConversationUsage(params.threadId, { total: params.tokenUsage.total });
      if (state.thread?.id === params.threadId) renderUsage();
    }
    return;
  }
  if (method === 'account/rateLimits/updated') {
    if (message.provider && message.provider !== selectedProvider()) return;
    if (state.connected && params.rateLimits) {
      if (usage.reading) usage.reading.updates.push(params.rateLimits);
      applyRateLimit(params.rateLimits); usage.updatedAt = Date.now(); renderUsage();
    }
    return;
  }
  if (method === 'account/updated') {
    if (message.provider && message.provider !== selectedProvider()) return;
    usage.generation++; usage.account = null; usage.reading = null; usage.error = null; usage.updatedAt = 0;
    renderUsage(); refreshUsage(); return;
  }
  if (method === 'provider/closed' || method === 'connection/closed') {
    for (const run of pendingContinuations.values()) {
      if (method === 'connection/closed' || run.provider === (message.provider || params.provider)) delete run.checking;
    }
  }
  if (method === 'provider/closed') {
    const provider = message.provider || params.provider;
    for (const entry of unconfirmedDrafts.values()) {
      if (entry.target.machine === accessKey() && identityProvider(entry.target.threadId) === provider) reopenPendingDraft(entry);
    }
    for (const id of workflows.keys()) if (identityProvider(id) === provider) endWorkflow(id, 'Disconnected');
    invalidateProviderConversationUsage(provider);
    for (const operation of composerSends.values()) {
      if (operation.stop && threadProvider(operation.edit.thread) === provider) operation.stop.reject(new Error('Agent disconnected before confirming the stop.'));
    }
    if (selectedProvider() === provider) flushStreamedItems();
    for (const threadId of recentTimelines.keys()) if (identityProvider(threadId) === provider) recentTimelines.delete(threadId);
    if (state.historyView && identityProvider(state.historyView.threadId) === provider && !reopenedDrafts(state.historyView.threadId).length) state.historyView = null;
    for (const threadId of activeChecks.keys()) if (identityProvider(threadId) === provider) activeChecks.delete(threadId);
    for (const threadId of state.nativeQueues.keys()) if (identityProvider(threadId) === provider) state.nativeQueues.delete(threadId);
    const agent = agentMetadata(provider); if (agent) agent.connected = false;
    for (const map of [state.active, activeStarts, peerTurns, state.resuming, mobileTurnsAwaitingId, interruptions]) for (const threadId of map.keys()) if (identityProvider(threadId) === provider) map.delete(threadId);
    for (const threadId of state.owned) if (identityProvider(threadId) === provider) state.owned.delete(threadId);
    for (const threadId of compacting.keys()) if (identityProvider(threadId) === provider) compacting.delete(threadId);
    for (const thread of [...state.threads, ...state.pinnedThreads.values(), ...(state.thread ? [state.thread] : [])]) if (threadProvider(thread) === provider) thread.status = { type: 'notLoaded' };
    for (const [key, request] of state.requests) if (request.provider === provider || identityProvider(request.params.threadId) === provider) state.requests.delete(key);
    for (const queue of state.queues.values()) if (queue.machine === accessKey() && threadProvider(queue.thread) === provider) pauseQueue(queue, 'provider-closed').catch(threadErrorHandler(queue.thread.id));
    if (selectedProvider() === provider) {
      if (state.loading) state.historyLoadFailed = true;
      state.selection++; state.loading = false; state.historyEvents = null;
    }
    if (!params.reconfigured) showError(`${agentName(provider)} disconnected: ${params.message || 'Connection closed'}`, { provider, kind: 'connection' });
    syncComposerAgent(); renderRequests(); updateBusy(); return;
  }
  if (method === 'connection/closed') {
    for (const entry of unconfirmedDrafts.values()) reopenPendingDraft(entry);
    for (const id of workflows.keys()) endWorkflow(id, 'Disconnected');
    for (const operation of composerSends.values()) operation.stop?.reject(new Error('Disconnected before confirming the stop.'));
    flushStreamedItems();
    activeChecks.clear();
    if (api.mobile && state.historyView) { rememberTimeline(); heldTimeline = recentTimelines.get(state.thread?.id) || null; }
    recentTimelines.clear();
    if (canUseOffline() && state.historyView && !state.historyLoadFailed) {
      state.offlineHistory = 'cached';
      state.turnCursor = null; $('older-turns').hidden = true;
    }
    state.historyView = null;
    clearQueueDrag(false);
    clearThreadDrag();
    clearProjectDrag(); $('project-menu').hidden = true;
    if (api.mobile) {
      for (const queue of state.queues.values()) {
        if (queue.machine !== accessKey()) continue;
        if (queue.steering) { pauseQueue(queue, 'connection-closed').catch(threadErrorHandler(queue.thread.id)); continue; }
        queue.retry = null;
        const turn = mobileTurnsAwaitingId.get(queue.thread.id) || state.active.get(queue.thread.id);
        if (turn && !queue.paused && queue.messages.length) queue.awaitedTurn ||= turn;
      }
      mobileTurnsAwaitingId.clear();
    } else pauseQueues('connection-closed');
    state.nativeQueues.clear();
    state.connected = false; state.owned.clear(); state.resuming.clear(); state.active.clear(); activeStarts.clear(); peerTurns.clear(); state.requests.clear(); compacting.clear(); interruptions.clear();
    resetThreadListRequests(true);
    if (state.loading) state.historyLoadFailed = true;
    state.selection++; state.loading = false; state.historyEvents = null;
    $('folder-dialog').close();
    if (canUseOffline() && !$('search').value.trim()) renderThreads();
    status(canUseOffline() ? 'Offline' : 'Disconnected'); renderRequests();
    if (!params.paused) showError(params.message || 'Connection closed', { provider: message.provider, kind: 'connection' });
    return;
  }
  if (id !== undefined) {
    const supported = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/tool/requestUserInput', 'item/permissions/requestApproval', 'mcpServer/elicitation/request'];
    if (supported.includes(method)) {
      activeChecks.delete(params.threadId);
      const fresh = !state.requests.has(id);
      state.requests.set(id, message); renderRequests();
      if (fresh && state.connected) playCompletionSound();
    }
    else {
      const provider = message.provider || identityProvider(params.threadId);
      const context = { threadId: params.threadId, provider };
      api.respond(id, {}).catch(threadErrorHandler(context.threadId, provider));
      showError(`${agentName(provider)} requested an unsupported interaction: ${method}`, context);
    }
    return;
  }
  if (method === 'thread/name/updated') {
    const manual = conversationSync.statusOptions === state.options && conversationSync.status?.manualTitles?.some(([id]) => id === params.threadId);
    if (!manual) applyName(params.threadId, params.threadName || params.name);
    return;
  }
  if (method === 'project/changed') { refreshProjects().catch(showError); return; }
  if (method === 'thread/project/updated') { applyProject(params.threadId, params.projectId); loadThreads().catch(showError); return; }
  if (method === 'serverRequest/resolved') { state.requests.delete(params.requestId); renderRequests(); return; }
  if (method === 'thread/status/changed') {
    if (params.status?.type === 'active') {
      const check = activeChecks.get(params.threadId);
      if (check) {
        // Send can queue now, but Steer still needs a confirmed turn ID.
        check.refresh = true;
        check.releaseSend?.();
      }
      if (api.mobile && !state.active.has(params.threadId) && !mobileTurnsAwaitingId.has(params.threadId)) {
        mobileTurnsAwaitingId.set(params.threadId, { after: observedTurns.get(queueKey(params.threadId)) });
        state.queues.get(queueKey(params.threadId))?.pendingSend?.abort();
      }
    } else if (mobileTurnsAwaitingId.has(params.threadId)) {
      const boundary = mobileTurnsAwaitingId.get(params.threadId);
      mobileTurnsAwaitingId.delete(params.threadId);
      const queue = state.queues.get(queueKey(params.threadId));
      if (queue?.messages.length) {
        queue.awaitedTurn ||= boundary;
        flushQueue(params.threadId).catch(threadErrorHandler(params.threadId));
      }
    }
    if (params.status?.type !== 'active') {
      if (!state.active.has(params.threadId)) { interruptions.delete(params.threadId); activeStarts.delete(params.threadId); }
      finishCompaction(params.threadId);
    }
    setThreadRuntimeStatus(params.threadId, params.status); updateBusy(params.threadId);
    if (params.status?.type === 'idle') {
      const ownedTurn = state.active.has(params.threadId) && state.owned.has(params.threadId);
      if (ownedTurn) reconcileActiveTurn(params.threadId).catch(error => trace('turn.reconcile.failed', { threadId: params.threadId, error: error.message }));
      if (!ownedTurn || state.loading) refreshReopenedDrafts(params.threadId);
    }
    return;
  }
  if ((method === 'turn/commandUpdated' || method === 'turn/started') && params.turn.sourceCommandId) {
    const run = workflows.get(params.threadId);
    if (run?.sending) run.owner = params.turn;
    else if (run?.turnId === params.turn.id && workflowOwnerChanged(run, params.turn)) endWorkflow(params.threadId, 'Stopped · another task took over');
  }
  if (method === 'turn/commandUpdated') return;
  if (method === 'turn/started' && !state.finished.has(params.turn.id)) {
    const run = workflows.get(params.threadId);
    if (run && !run.sending && run.turnId !== params.turn.id) endWorkflow(params.threadId, 'Stopped · another turn started');
    if (!run && workflowResults.delete(params.threadId) && state.thread?.id === params.threadId) renderWorkflow();
    mobileTurnsAwaitingId.delete(params.threadId);
    settleActiveCheck(params.threadId);
    if (compacting.get(params.threadId)?.turnId !== params.turn.id) finishCompaction(params.threadId);
    state.owned.add(params.threadId); state.writerConflicts.delete(queueKey(params.threadId));
    setCompletion(params.threadId);
    setThreadRuntimeStatus(params.threadId, { type: 'active' });
    if (state.active.get(params.threadId) !== params.turn.id) state.queues.get(queueKey(params.threadId))?.pendingSend?.abort();
    const send = composerSends.get(queueKey(params.threadId));
    if (send?.stop && send.edit.latestTurnId !== params.turn.id) send.stop.reject(staleEditError(send.edit));
    const stop = interruptions.get(params.threadId);
    if (stop && !stop.turnId && stop.pending) stop.turnId = params.turn.id;
    else if (stop && stop.turnId !== params.turn.id) interruptions.delete(params.threadId);
    setActiveTurn(params.threadId, params.turn); updateBusy(params.threadId);
    observeInterruptionReplacement(params.threadId, params.turn);
  }
  if ((method === 'item/completed' || method === 'item/started' && message.provider === 'zcode') && params.item.type === 'userMessage' && params.turnId) {
    if (message.provider === 'zcode' && params.firstPrompt) {
      state.newThreads.delete(params.threadId);
      requestTitle({ id: params.threadId, preview: params.item.content[0]?.text });
    }
    const promptTurn = { id: params.turnId, sourceCommandId: params.sourceCommandId };
    const send = composerSends.get(queueKey(params.threadId));
    if (send) send.promptTurn = promptTurn;
    const retry = pendingQueueRetry(state.queues.get(queueKey(params.threadId)));
    if (retry) retry.promptTurn = promptTurn;
    const pending = unconfirmedDrafts.get(pendingDraftKey(params.threadId, params.turnId));
    if (pending && matchesTurnCommand(pending, promptTurn)) settleSentDraft(params.threadId, { ...promptTurn, items: [params.item] });
  }
  const firstCompletion = method === 'turn/completed' && !state.finished.has(params.turn.id);
  if (method === 'turn/completed') {
    // A ZCode history reset can reuse a completed turn ID for a new draft.
    const fromPeer = params.fromPeer || params.turn.fromPeer || peerTurns.get(params.threadId) === params.turn.id;
    if (fromPeer && peerTurns.get(params.threadId) === params.turn.id) peerTurns.delete(params.threadId);
    let completedDraftTurn = fromPeer ? params.turn : undefined;
    const send = composerSends.get(queueKey(params.threadId));
    if (send) send.finishedTurn = params.turn;
    const retry = pendingQueueRetry(state.queues.get(queueKey(params.threadId)));
    if (retry) retry.finishedTurn = params.turn;
    const pending = unconfirmedDrafts.get(pendingDraftKey(params.threadId, params.turn.id));
    if (pending && !matchesTurnCommand(pending, params.turn)) reopenPendingDraft(pending);
    if (pending?.reopened && !pending.verifyPrompt && state.thread?.id === params.threadId && recordedPrompt(params.turn)) {
      const temporary = state.items.get(pending.temporaryId);
      const prompt = temporary?.item;
      const confirmed = temporary && confirmedHistoryPrompt(temporary, params.turn);
      if (confirmed) adoptPendingPrompt(temporary, confirmed);
      const items = params.turn.items || [];
      completedDraftTurn = prompt && !items.some(item => item.type === 'userMessage')
        ? { ...params.turn, items: [prompt, ...items] } : params.turn;
    }
    settleSentDraft(params.threadId, params.turn, true);
    if (firstCompletion || params.turn.sourceCommandId) workflowCompletion(params.threadId, params.turn);
    else if (identityProvider(params.threadId) === 'zcode') workflowCompletion(params.threadId, params.turn, true);
    if (firstCompletion && identityProvider(params.threadId) === 'claude') {
      usage.totals.delete(params.threadId); usage.totalReads.delete(params.threadId);
      if (state.thread?.id === params.threadId && $('conversation-usage-tooltip').matches(':popover-open')) void readConversationUsage(params.threadId);
    }
    if (activeChecks.get(params.threadId)?.turnId === params.turn.id) settleActiveCheck(params.threadId);
    finishCompaction(params.threadId, params.turn.id);
    const activeTurn = state.active.get(params.threadId);
    const currentTurn = !activeTurn || activeTurn === params.turn.id;
    const currentCompletion = firstCompletion && currentTurn;
    if (currentCompletion) {
      interruptions.delete(params.threadId);
      observedTurns.set(queueKey(params.threadId), params.turn.id);
      mobileTurnsAwaitingId.delete(params.threadId);
      setThreadRuntimeStatus(params.threadId, { type: 'idle' });
      if (['completed', 'failed', 'interrupted'].includes(params.turn.status)) {
        if (send?.stop && send.edit.latestTurnId === params.turn.id) send.stop.resolve();
        if (isViewingLatest(params.threadId)) { setCompletion(params.threadId); setUnread(params.threadId, false); }
        else setCompletion(params.threadId, params.turn.status, params.turn.completedAtMs);
      }
      const queue = state.queues.get(queueKey(params.threadId));
      if (queue?.steering?.turnId === params.turn.id && params.turn.status === 'completed') {
        queue.steering.completed = true;
        queue.steering.ready = true;
      }
      if (state.connected && params.turn.status === 'completed') {
        const next = queue?.messages[0];
        if (next?.workflowShortcut?.workflow.usePreviousReply && params.turn.statusKnown !== false) {
          const reply = workflowReply(params.turn);
          if (reply && reply.length <= 32000) queuedWorkflowReplies.set(next, { id: params.turn.id, reply });
        }
        if (identityProvider(params.threadId) === 'claude' && queue?.messages.length && (!queue.paused || queue.interruptionResume)) {
          // Another task may have stopped on the peer since this completion was observed.
          if (fromPeer) requireQueueHistory(queue, params.turn.id);
          // A local completion can precede its start acknowledgement. The writer verifies this ID under lock.
          else queue.awaitedTurn = { completed: params.turn.id };
        } else if (queue?.awaitedTurn === params.turn.id) delete queue.awaitedTurn;
        observeInterruptionReplacement(params.threadId, params.turn);
        if (queue?.completedTurns) queue.completedTurns.set(params.turn.id, params.workContinues);
        else if (!pendingQueueRetry(queue)) chimeIfFinished(params.threadId, undefined, params.workContinues);
      }
      if (queue && stopsQueue(params.turn.status)) {
        queue.steering = null;
        if (!reconciledRetry || queue.retry !== reconciledRetry) pauseQueue(queue, 'turn-' + params.turn.status, params.turn.id).catch(threadErrorHandler(params.threadId));
      }
    }
    state.finished.add(params.turn.id);
    if (state.finished.size > 1000) state.finished.delete(state.finished.values().next().value);
    if (state.active.get(params.threadId) === params.turn.id) state.active.delete(params.threadId);
    if (currentCompletion) activeStarts.delete(params.threadId);
    let requestsChanged = false;
    for (const [key, request] of state.requests) {
      if (request.params.threadId === params.threadId && (request.params.turnId === params.turn.id || !request.params.turnId && currentCompletion)) {
        state.requests.delete(key);
        requestsChanged = true;
      }
    }
    if (requestsChanged) renderRequests(params.threadId); else updateBusy(params.threadId);
    if (currentTurn && state.thread?.id === params.threadId) setUnfinished(params.threadId, { ...params.turn, items: undefined });
    if (params.turn.error) showError(params.turn.error, { threadId: params.threadId, provider: message.provider });
    if (firstCompletion) refreshCompletedProject(params.threadId);
    if (currentTurn && (firstCompletion || pending?.reopened)) refreshReopenedDrafts(params.threadId, completedDraftTurn);
    flushQueue(params.threadId).catch(threadErrorHandler(params.threadId));
  }
  if (method === 'error') {
    const run = workflows.get(params.threadId);
    if (run && !params.willRetry && (!params.turnId || params.turnId === run.turnId || run.sending)) endWorkflow(params.threadId, 'Stopped');
    if (!params.willRetry) { finishCompaction(params.threadId, params.turnId); updateBusy(); }
    const queue = state.queues.get(queueKey(params.threadId));
    const currentTurn = !params.turnId || !state.active.has(params.threadId) || state.active.get(params.threadId) === params.turnId;
    const provider = message.provider || (params.threadId ? identityProvider(params.threadId) : undefined);
    const context = { threadId: params.threadId, provider, retryTurnId: params.willRetry ? params.turnId : undefined };
    if (queue && !params.willRetry && currentTurn) {
      pauseQueue(queue, 'native-error', params.turnId || state.active.get(params.threadId)).catch(threadErrorHandler(params.threadId, provider));
      renderQueue();
    }
    showError(params.error?.message || params.message || `${agentName(provider)} reported an error.`, context);
  }
  if (firstCompletion && params.threadId !== state.thread?.id) saveRecentChats(4000);
  if (!state.thread || params.threadId !== state.thread.id) return;
  if (state.historyEvents && (method.startsWith('item/') || method === 'turn/completed' || method === 'turn/started')) { state.historyEvents.push(message); return; }
  if (state.historyView?.threadId === state.thread.id && (method.startsWith('item/') || method === 'turn/completed' || method === 'turn/started')) {
    const turnId = params.turnId || params.turn?.id || state.items.get(params.itemId)?.turnId;
    if (turnId) {
      if (!state.historyView.turns.has(turnId)) state.historyView.turns.set(turnId, null);
      state.historyView.dirtyTurns.add(turnId);
    }
  }
  if (method === 'item/started' || method === 'item/completed') {
    streamReads.delete(params.item.id);
    let pendingPrompt;
    if (params.item.type === 'userMessage' && params.item.id) {
      for (const [key, record] of state.items) {
        if (!key.startsWith('pending-')) continue;
        if (record.turnId === params.turnId && params.turnId && userPromptText(record.item) === userPromptText(params.item)) {
          pendingPrompt = record;
        } else if (!record.turnId) { record.element.remove(); state.items.delete(key); }
      }
    }
    const confirmed = renderItem({ ...params.item, startedAtMs: params.item.startedAtMs ?? params.startedAtMs, completedAtMs: params.item.completedAtMs ?? params.completedAtMs }, false, params.turnId);
    if (pendingPrompt) void reconcilePendingPrompt(pendingPrompt, params.threadId, confirmed);
    if (conversationFind && (params.item.type === 'userMessage' || method === 'item/completed' && confirmed?.element.classList.contains('message'))) refreshFind();
    updateBusy(params.threadId);
  }
  if (firstCompletion) {
    retryPendingPrompts(params.turn.id);
    refreshFind();
  }
  if (streaming) {
    if (!params.itemId) return;
    const pending = streamedItems.get(params.itemId);
    const current = pending?.selection === state.selection && pending.options === state.options && pending.threadId === params.threadId;
    const base = current ? pending.item : state.items.get(params.itemId)?.item;
    let item = { ...base, id: params.itemId };
    if (Number.isSafeInteger(params.baseSequence) && Number.isSafeInteger(params.historySequence)) {
      const read = streamReads.get(params.itemId);
      item = read && read.options === state.options && read.selection === state.selection ? null : applyVersionedStream(base, message);
      if (!item) { recoverVersionedStream(message); return; }
      if (item === base) return;
    } else if (method === 'item/commandExecution/outputDelta') {
      item.type = 'commandExecution';
      item.aggregatedOutput = (item.aggregatedOutput || '') + params.delta;
    } else if (method === 'item/reasoning/summaryTextDelta') {
      item.type = 'reasoning';
      const summary = [...(item.summary || [])], index = params.summaryIndex || 0;
      summary[index] = (summary[index] || '') + params.delta;
      item.summary = summary;
    } else {
      item.type = method === 'item/plan/delta' ? 'plan' : 'agentMessage';
      item.text = (item.text || '') + params.delta;
    }
    streamedItems.set(item.id, { options: state.options, selection: state.selection, threadId: params.threadId, turnId: params.turnId || (current ? pending.turnId : null), item });
    streamFrame ??= requestAnimationFrame(flushStreamedItems);
    return;
  }
  if (firstCompletion) cacheOfflineHistory(state.thread);
  scrollToBottom();
}
function questionFields(card, questions) {
  const fields = questions.map(question => {
    const group = document.createElement('div'); group.className = 'question-group';
    const title = document.createElement('div');
    markdown(title, question.question || question.title, true);
    group.append(title);
    const input = document.createElement('input');
    input.type = question.isSecret ? 'password' : 'text';
    input.placeholder = question.options?.length ? 'Other answer…' : 'Your answer';
    input.setAttribute('aria-label', question.question || question.title);
    const name = crypto.randomUUID();
    const choices = (question.options || []).map(option => {
      const label = document.createElement('label');
      const choice = document.createElement('input');
      choice.type = question.multiSelect ? 'checkbox' : 'radio';
      choice.name = name;
      choice.value = typeof option === 'string' ? option : option.label;
      choice.onchange = () => { if (!question.multiSelect) input.value = ''; };
      label.append(choice, choice.value + (option.description ? ' — ' + option.description : ''));
      group.append(label);
      return choice;
    });
    input.oninput = () => { if (!question.multiSelect) for (const choice of choices) choice.checked = false; };
    group.append(input); card.append(group);
    return () => {
      const values = choices.filter(choice => choice.checked).map(choice => choice.value);
      if (input.value.trim()) values.push(input.value);
      if (!values.length) { input.focus(); throw new Error('Answer each question before sending.'); }
      return values;
    };
  });
  return () => fields.map(read => read());
}

// Async Codex questions are messages, with no pending RPC to resolve.
function renderAsyncQuestions(record) {
  const { questions } = record.item;
  const signature = JSON.stringify(questions);
  if (record.questionSignature === signature) return;
  record.questionSignature = signature;
  record.element.classList.add('has-questions');
  record.element.querySelector('.async-question')?.remove();
  const card = document.createElement('div'); card.className = 'request-card async-question';
  const read = questionFields(card, questions);
  const actions = document.createElement('div'); actions.className = 'request-actions';
  const button = document.createElement('button'); button.type = 'button'; button.textContent = 'Send answer';
  button.onclick = async () => {
    const thread = state.thread;
    if (!thread || state.items.get(record.item.id) !== record || !card.checkVisibility() || button.disabled) return;
    try {
      if (switchingAgent() || shortcutUnavailable({ mode: 'send' }) || composerSending()) throw new Error('Finish switching or sending before answering.');
      const text = read().map((answers, i) => (questions.length === 1 ? '' : `${i + 1}. `) + answers.join(', ')).join('\n');
      button.disabled = true;
      if (turnBlocksSend(thread.id)) {
        if (!canSteerTurn(thread) || state.active.get(thread.id) !== record.turnId) throw new Error('This question is outside the current task. Wait for it to finish before answering.');
        await submitMessage({ ...workflowMessage(thread), text, input: messageInput(text, []), images: [] }, true);
      } else {
        const result = await send(null, false, { shortcut: text, skills: [], answer: true });
        if (!result || result.failed) { button.disabled = false; return; }
        if (result.queued) { button.textContent = 'Answer queued'; return; }
      }
      button.textContent = 'Answer sent';
    } catch (error) { button.disabled = false; showError(error, { threadId: thread.id }); }
  };
  actions.append(button); card.append(actions); record.element.append(card);
}

function renderRequests(threadId = null) {
  for (const [id, card] of state.requestCards) {
    if (!state.requests.has(id)) { card.remove(); state.requestCards.delete(id); }
    else {
      const threadId = state.requests.get(id).params.threadId;
      card.hidden = Boolean(threadId && threadId !== state.thread?.id);
    }
  }
  for (const [id, request] of state.requests) {
    if (request.params.threadId && request.params.threadId !== state.thread?.id) continue;
    const existing = state.requestCards.get(id);
    if (existing) { existing.hidden = false; continue; }
    const card = document.createElement('div'); card.className = 'request-card';
    const heading = document.createElement('strong');
    const name = agentName(request.provider || identityProvider(request.params.threadId));
    heading.textContent = request.method.includes('requestUserInput') ? `${name} has a question` : `${name} needs your approval`;
    const reason = document.createElement('p'); reason.textContent = request.params.reason || request.params.message || '';
    card.append(heading, reason);
    const actions = document.createElement('div'); actions.className = 'request-actions';
    const action = (label, result) => {
      const button = document.createElement('button'); button.textContent = label;
      button.onclick = async () => {
        const reportError = threadErrorHandler(request.params.threadId, request.provider);
        try {
          button.disabled = true;
          const answer = typeof result === 'function' ? result() : result;
          await api.respond(id, answer);
          state.requests.delete(id); renderRequests();
        } catch (error) { button.disabled = false; reportError(error); }
      };
      actions.append(button);
    };
    if (request.method === 'item/tool/requestUserInput') {
      const { questions } = request.params;
      const read = questionFields(card, questions);
      action('Send answer', () => {
        return { answers: Object.fromEntries(read().map((answers, i) => [questions[i].id, { answers }])) };
      });
    } else if (request.method === 'item/permissions/requestApproval') {
      const pre = document.createElement('pre'); pre.textContent = JSON.stringify(request.params.permissions, null, 2); card.append(pre);
      action('Allow this turn', { permissions: request.params.permissions, scope: 'turn' });
      action('Decline', { permissions: {} });
    } else if (request.method === 'mcpServer/elicitation/request') {
      const pre = document.createElement('pre'); pre.textContent = JSON.stringify(request.params.requestedSchema || request.params.url || {}, null, 2); card.append(pre);
      const input = document.createElement('textarea'); input.placeholder = 'Response as JSON'; card.append(input);
      action('Submit', () => ({ action: 'accept', content: JSON.parse(input.value || '{}') }));
      action('Decline', { action: 'decline' });
    } else {
      const pre = document.createElement('pre'); pre.textContent = request.params.command || request.params.grantRoot || 'Apply the proposed file changes shown above.'; card.append(pre);
      const available = request.params.availableDecisions;
      if (!available || available.includes('accept')) action('Allow once', { decision: 'accept' });
      action('Decline', { decision: 'decline' });
    }
    card.append(actions); $('requests').append(card);
    state.requestCards.set(id, card);
  }
  $('requests').hidden = ![...state.requestCards.values()].some(card => !card.hidden);
  updateBusy(threadId);
}
async function browseFolders(path) {
  const generation = ++state.folderGeneration;
  state.folderPath = null;
  $('use-folder').disabled = true;
  $('folder-error').textContent = '';
  $('folder-list').replaceChildren();
  $('folder-status').textContent = isLocal() ? 'Loading local folders…' : 'Loading server folders…';
  try {
    path = path.trim();
    if (isLocal()) path = path.replace(/\\/g, '/');
    if ((!path.startsWith('/') && !(isLocal() && /^[a-z]:\//i.test(path))) || path.includes('\0')) throw new Error('Enter an absolute folder path.');
    $('folder-location').value = path;
    const result = await rpc('fs/readDirectory', { path });
    if (generation !== state.folderGeneration || !$('folder-dialog').open) return;
    state.folderPath = path;
    const entries = result.entries.filter(entry => entry.isDirectory).sort((a, b) => Number(a.fileName.startsWith('.')) - Number(b.fileName.startsWith('.')) || a.fileName.localeCompare(b.fileName));
    for (const entry of entries) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.folderName = entry.fileName;
      const icon = document.createElement('span'); icon.textContent = '▱';
      const name = document.createElement('span'); name.textContent = entry.fileName;
      const arrow = document.createElement('span'); arrow.textContent = '›';
      button.append(icon, name, arrow);
      button.onclick = () => browseFolders(path.replace(/\/$/, '') + '/' + entry.fileName);
      $('folder-list').append(button);
    }
    $('folder-status').textContent = entries.length ? `${entries.length} subfolders · select one to open it` : 'No subfolders. You can use this folder.';
    $('parent-folder').disabled = path === '/' || /^[a-z]:\/$/i.test(path);
    $('use-folder').textContent = folderActionLabel(path);
    $('use-folder').disabled = false;
  } catch (error) {
    if (generation !== state.folderGeneration) return;
    $('folder-status').textContent = '';
    $('folder-error').textContent = error.message;
  }
}
function folderActionLabel(path) {
  if (state.folderPurpose === 'project') return 'Add this folder as a project →';
  if (state.thread?.cwd && !state.thread.projectId && path && normalizedFolder(state.thread.cwd) === normalizedFolder(path) && supports('thread/metadata/update') && (supports('project/create') || projectAtPath(path))) return 'Group this conversation here →';
  return state.thread ? 'Start a new conversation in this folder →' : 'Use this folder →';
}
async function openProjectPicker(purpose = 'conversation') {
  if (!state.connected || state.sending) return;
  state.folderPurpose = purpose === 'project' || purpose === 'sync-project' ? purpose : 'conversation';
  $('folder-host').textContent = $('server-host').textContent;
  $('use-folder').textContent = folderActionLabel(state.thread?.cwd || $('workspace').value);
  $('folder-dialog').showModal();
  await browseFolders(state.thread?.cwd || $('workspace').value || '/');
}
async function chooseSharedProjectFolder(project) {
  state.syncProject = { project, options: state.options };
  await openProjectPicker('sync-project');
  $('use-folder').textContent = `Use folder for ${project.name}`;
}
$('browse-workspace').onclick = openProjectPicker;
$('choose-project').onclick = openProjectPicker;
$('close-folders').onclick = () => $('folder-dialog').close();
$('folder-dialog').onclose = () => { state.folderGeneration++; state.folderPath = null; };
$('folder-form').onsubmit = event => { event.preventDefault(); browseFolders($('folder-location').value); };
$('folder-location').oninput = () => { state.folderGeneration++; state.folderPath = null; $('use-folder').disabled = true; };
$('parent-folder').onclick = () => browseFolders(($('folder-location').value.replace(/\/+$/, '').replace(/\/[^/]*$/, '')) || '/');
$('use-folder').onclick = async () => {
  if (!state.folderPath || !state.connected || $('use-folder').disabled) return;
  if (state.folderPurpose === 'sync-project') {
    const target = state.syncProject, options = state.options, root = state.folderPath;
    if (!target || target.options !== options) return;
    $('use-folder').disabled = true;
    try {
      const project = await api.mapSyncProject(target.project.sharedId, root);
      if (options !== state.options) return;
      $('folder-dialog').close();
      await refreshProjects();
      startProject(project); await refreshConversationSync();
    } catch (error) { $('folder-error').textContent = error.message; }
    finally { $('use-folder').disabled = !state.folderPath || !state.connected; }
    return;
  }
  if (state.folderPurpose === 'project') {
    state.projectDraft = { path: state.folderPath, options: state.options, idempotencyKey: crypto.randomUUID() };
    $('save-project').disabled = false;
    $('project-title').textContent = $('save-project').textContent = 'Add project';
    $('project-path').value = state.folderPath;
    $('project-name').value = state.folderPath.replace(/\/+$/, '').split('/').pop() || 'Project';
    $('project-error').textContent = ''; $('folder-dialog').close(); $('project-dialog').showModal(); $('project-name').select();
    return;
  }
  const path = state.folderPath, options = state.options, provider = selectedProvider(), generation = state.folderGeneration, selection = state.selection;
  const operation = {}; state.folderSelecting = operation;
  const current = () => state.folderSelecting === operation && state.options === options && state.connected && state.folderGeneration === generation && state.folderPath === path && state.selection === selection && selectedProvider() === provider;
  $('use-folder').disabled = true; $('folder-error').textContent = '';
  try {
    let project = projectAtPath(path, provider);
    if (!project && supports('project/create', provider)) {
      let draft = state.folderProject;
      if (!draft || draft.options !== options || draft.path !== normalizedFolder(path) || draft.provider !== provider) draft = state.folderProject = { options, path: normalizedFolder(path), provider, idempotencyKey: crypto.randomUUID() };
      $('folder-status').textContent = 'Adding project…';
      project = draft.project || (await rpc('project/create', { provider, name: (normalizedFolder(path).split('/').pop() || 'Project').slice(0, 120), roots: [{ path }], idempotencyKey: draft.idempotencyKey })).project;
      draft.project = project;
    }
    if (!current()) return;
    if (project) {
      if (!projects.data.some(entry => entry.id === project.id)) projects.data.push(project);
      projects.collapsed.delete(project.id);
      if (state.thread?.cwd && !state.thread.projectId && normalizedFolder(state.thread.cwd) === normalizedFolder(path) && supports('thread/metadata/update', provider)) {
        await moveThreadToProject(state.thread, project.id, options);
        if (!current()) return;
        $('folder-dialog').close(); $('prompt').focus(); return;
      }
    }
    projects.selected = project?.id || null;
    $('workspace').value = path;
    $('thread-path').textContent = path;
    if (state.thread) resetThread(undefined, project ? identityProvider(project.id) : undefined);
    else { automaticNewChatModel = null; changeDraftWorkspace(); }
    renderThreads();
    $('folder-dialog').close(); $('prompt').focus();
  } catch (error) {
    if (current()) { $('folder-status').textContent = ''; $('folder-error').textContent = error.message; }
  } finally {
    if (state.folderSelecting === operation) { state.folderSelecting = null; $('use-folder').disabled = !state.folderPath || !state.connected; }
  }
};
$('cancel-project').onclick = () => $('project-dialog').close();
$('project-form').onsubmit = async event => {
  event.preventDefault();
  const draft = state.projectDraft; const name = $('project-name').value.trim();
  if (!draft || draft.options !== state.options || !name || name.length > 120 || !state.connected || $('save-project').disabled) return;
  $('save-project').disabled = true; $('project-error').textContent = '';
  try {
    const existing = !draft.projectId && projectAtPath(draft.path);
    const project = draft.projectId
      ? (await rpc('project/update', { projectId: draft.projectId, name })).project
      : existing || (await rpc('project/create', { name, roots: [{ path: draft.path }], idempotencyKey: draft.idempotencyKey })).project;
    if (draft.options !== state.options || draft !== state.projectDraft) return;
    const index = projects.data.findIndex(entry => entry.id === project.id);
    if (index < 0) projects.data.push(project); else projects.data[index] = project;
    $('project-dialog').close();
    if (draft.projectId) renderThreads(); else startProject(project);
    await refreshProjects().catch(showError);
  } catch (error) { if (draft.options === state.options && draft === state.projectDraft) $('project-error').textContent = error.message; }
  finally { if (draft === state.projectDraft) $('save-project').disabled = false; }
};
function showProjectMenu(project, x, y) {
  state.contextProject = { project, options: state.options };
  $('thread-menu').hidden = true;
  const menu = $('project-menu'); menu.hidden = false;
  const index = projects.data.findIndex(entry => entry.id === project.id);
  $('open-project').disabled = !state.connected || state.sending || state.commandBusy || state.loading;
  $('open-project').textContent = projects.expanded.has(project.id) ? 'Show fewer conversations' : 'Expand conversations';
  $('rename-project').disabled = !state.connected || project.needsFolder;
  $('move-project-up').disabled = project.needsFolder || !state.connected || projectDrag.pending === state.options || index <= 0;
  $('move-project-down').disabled = project.needsFolder || !state.connected || projectDrag.pending === state.options || index < 0 || index === projects.data.length - 1;
  menu.style.left = Math.max(0, Math.min(x, innerWidth - menu.offsetWidth)) + 'px';
  menu.style.top = Math.max(0, Math.min(y, innerHeight - menu.offsetHeight)) + 'px';
  $('rename-project').focus();
}
$('open-project').onclick = async () => {
  const target = state.contextProject;
  if (!target || target.options !== state.options || !state.connected || state.sending || state.commandBusy || state.loading) return;
  try {
    if (projects.expanded.has(target.project.id)) { projects.expanded.delete(target.project.id); await loadThreads(); }
    else await expandProject(target.project);
  } catch (error) { showError(error); }
};
$('project-settings').onclick = () => {
  const target = state.contextProject;
  if (!target || target.options !== state.options) return;
  state.projectView = target;
  $('project-view-name').textContent = target.project.name;
  $('project-view-path').textContent = target.project.needsFolder ? 'Choose this project’s folder on this computer.' : target.project.roots.map(root => root.path).join('\n');
  $('map-project-folder').hidden = !target.project.sharedId;
  $('startup-project').checked = preferences.startupProjects[accessKey()] === target.project.id;
  $('startup-project').disabled = Boolean(target.project.needsFolder); $('project-view-error').textContent = '';
  $('project-view-dialog').showModal();
};
$('close-project-view').onclick = () => $('project-view-dialog').close();
$('map-project-folder').onclick = () => {
  const target = state.projectView;
  if (target?.options !== state.options) return;
  $('project-view-dialog').close(); chooseSharedProjectFolder(target.project).catch(showError);
};
$('startup-project').onchange = async () => {
  const target = state.projectView;
  if (!target || target.options !== state.options) return;
  const machine = accessKey(); const projectId = $('startup-project').checked ? target.project.id : null;
  $('startup-project').disabled = true; $('project-view-error').textContent = '';
  try { await savePreferences({ startupProject: { machine, projectId } }); }
  catch (error) { if (state.projectView === target) { $('startup-project').checked = preferences.startupProjects[machine] === target.project.id; $('project-view-error').textContent = error.message; } }
  finally { if (state.projectView === target) $('startup-project').disabled = false; }
};
$('open-project-view').onclick = async () => {
  const target = state.projectView;
  if (!target || target.options !== state.options) return;
  $('project-view-dialog').close();
  try { await expandProject(target.project); } catch (error) { showError(error); }
};
$('rename-project').onclick = () => {
  const target = state.contextProject;
  if (!state.connected || !target || target.options !== state.options) return;
  const project = projects.data.find(entry => entry.id === target.project.id);
  if (!project) return;
  state.projectDraft = { projectId: project.id, options: state.options };
  $('save-project').disabled = false;
  $('project-title').textContent = 'Rename project'; $('save-project').textContent = 'Save';
  $('project-name').value = project.name; $('project-path').value = project.roots.map(root => root.path).join(', ');
  $('project-error').textContent = ''; $('project-dialog').showModal(); $('project-name').select();
};
for (const direction of ['up', 'down']) $(`move-project-${direction}`).onclick = () => {
  const target = state.contextProject;
  if (!target || target.options !== state.options) return;
  const index = projects.data.findIndex(project => project.id === target.project.id);
  if (index < 0 || direction === 'up' && index === 0 || direction === 'down' && index === projects.data.length - 1) return;
  moveProject(target.project.id, projects.data[index + (direction === 'up' ? -1 : 2)]?.id || null, target.options).catch(showError);
};
async function moveProject(projectId, beforeProjectId, options = state.options) {
  if (beforeProjectId && identityProvider(beforeProjectId) !== identityProvider(projectId)) throw new Error('Projects can only be reordered within their agent.');
  if (!state.connected || options !== state.options || projectDrag.pending === options || projectId === beforeProjectId) return;
  const index = projects.data.findIndex(project => project.id === projectId);
  if (index < 0 || beforeProjectId && !projects.data.some(project => project.id === beforeProjectId) || (projects.data[index + 1]?.id || null) === beforeProjectId) return;
  projectDrag.pending = options;
  try {
    await rpc('project/move', { projectId, beforeProjectId });
    if (options === state.options && await loadProjects()) renderThreads();
  } finally { if (projectDrag.pending === options) projectDrag.pending = null; }
}
function clearProjectDrag() {
  projectDrag.source = null;
  for (const element of $('threads').querySelectorAll('.project-dragging,.drop-before,.drop-after')) element.classList.remove('project-dragging', 'drop-before', 'drop-after');
}
function bindProjectDrag(group, header, project) {
  header.draggable = state.connected;
  header.ondragstart = event => {
    if (!state.connected || projectDrag.pending === state.options || event.target.closest('.project-new,.project-menu-button') || !event.dataTransfer) { event.preventDefault(); return; }
    clearThreadDrag(); clearProjectDrag();
    projectDrag.source = { projectId: project.id, options: state.options, token: crypto.randomUUID() };
    event.dataTransfer.setData(projectDrag.type, projectDrag.source.token); event.dataTransfer.effectAllowed = 'move';
    group.classList.add('project-dragging'); $('project-menu').hidden = true; $('thread-menu').hidden = true;
  };
  header.ondragend = clearProjectDrag;
  const valid = event => state.connected && projectDrag.source && projectDrag.source.options === state.options && projectDrag.source.projectId !== project.id && event.dataTransfer?.types.includes(projectDrag.type);
  const after = event => event.clientY >= header.getBoundingClientRect().top + header.getBoundingClientRect().height / 2;
  group.addEventListener('dragover', event => {
    if (!valid(event)) return;
    event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'move';
    for (const target of $('threads').querySelectorAll('.drop-before,.drop-after')) target.classList.remove('drop-before', 'drop-after');
    group.classList.add(after(event) ? 'drop-after' : 'drop-before');
  });
  group.addEventListener('dragleave', event => { if (!(event.relatedTarget instanceof Node) || !group.contains(event.relatedTarget)) group.classList.remove('drop-before', 'drop-after'); });
  group.addEventListener('drop', event => {
    if (!valid(event) || event.dataTransfer.getData(projectDrag.type) !== projectDrag.source.token) return;
    event.preventDefault(); event.stopPropagation();
    const source = projectDrag.source;
    const index = projects.data.findIndex(entry => entry.id === project.id);
    const beforeProjectId = after(event) ? projects.data[index + 1]?.id || null : project.id;
    clearProjectDrag(); moveProject(source.projectId, beforeProjectId, source.options).catch(showError);
  });
}
function applyProject(threadId, projectId) {
  if (pendingThreadSearch?.generation === state.listGeneration) pendingThreadSearch.needsRefresh = true;
  pendingThreadReads.delete(threadId);
  for (const thread of [...state.threads, ...state.pinnedThreads.values(), ...(state.thread ? [state.thread] : [])]) if (thread.id === threadId) thread.projectId = projectId;
  for (const thread of [searchCatalog.find(entry => entry.id === threadId), state.threadSearch?.titles?.get(threadId), pendingThreadSearch?.titles.get(threadId)]) if (thread) thread.projectId = projectId;
  if (state.thread?.id === threadId) projects.selected = projectId;
  renderThreads();
}
function clearThreadDrag() {
  const source = threadDrag.source;
  if (!source) return;
  threadDrag.source = null;
  source.button.classList.remove('dragging');
  setThreadDropMarker();
  for (const group of source.searchGroups) group.hidden = true;
  if (threadDrag.renderPending || threadDrag.indicatorsPending) queueMicrotask(() => {
    if (threadDrag.renderPending) renderThreads();
    else if (threadDrag.indicatorsPending) renderThreadIndicators();
  });
}
function setThreadDropMarker(element, className) {
  const previous = threadDrag.marker;
  if (previous?.element === element && previous?.className === className) return;
  if (previous) previous.element.classList.remove(previous.className);
  threadDrag.marker = element ? { element, className } : null;
  if (element) element.classList.add(className);
}
function clearThreadDropMarkerOnLeave(event, element) {
  if (threadDrag.marker?.element === element && (!(event.relatedTarget instanceof Node) || !element.contains(event.relatedTarget))) setThreadDropMarker();
}
function currentDraggedThread(threadId, projectId) {
  const current = sidebarThreads($('search').value.trim().toLowerCase()).get(threadId);
  return current && (current.projectId || null) === projectId && state.archiving?.threadId !== threadId ? current : null;
}
const threadOrderKey = (projectId, machine = accessKey()) => JSON.stringify([machine, projectId]);
function sortProjectThreads(threads, projectId, order, pinnedIds = state.pinnedIds) {
  const machine = accessKey();
  const ids = order?.ids ?? preferences.threadOrders[machine]?.[projectId] ?? [];
  const rank = new Map(ids.map((id, index) => [id, index]));
  const cutoff = order?.cutoff ?? preferences.threadOrderCutoffs[machine]?.[projectId] ?? Infinity;
  const position = thread => rank.get(thread.id) ?? (Number.isFinite(thread.createdAt) && thread.createdAt >= cutoff ? -1 : Number.MAX_SAFE_INTEGER);
  return threads.sort((a, b) => {
    const aRank = position(a), bRank = position(b);
    return Number(pinnedIds.has(b.id)) - Number(pinnedIds.has(a.id)) || aRank - bRank || (aRank === -1 ? b.createdAt - a.createdAt || b.id.localeCompare(a.id) : 0);
  });
}
function bindThreadOrder(row, thread, titleMatch) {
  const projectId = thread.projectId;
  const valid = event => {
    const source = threadDrag.source;
    return state.connected && source && source.options === state.options && source.threadId !== thread.id && source.projectId === projectId && source.titleMatch === titleMatch && state.pinnedIds.has(source.threadId) === state.pinnedIds.has(thread.id) && !threadDrag.orderPending.has(threadOrderKey(projectId)) && !state.pinning.has(source.threadId) && !state.pinning.has(thread.id) && state.archiving?.threadId !== thread.id && event.dataTransfer?.types.includes(threadDrag.type);
  };
  const after = event => {
    const rect = row.getBoundingClientRect();
    return event.clientY >= rect.top + rect.height / 2;
  };
  row.ondragover = event => {
    if (!valid(event)) return;
    event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'move';
    setThreadDropMarker(row, after(event) ? 'drop-after' : 'drop-before');
  };
  row.ondragleave = event => clearThreadDropMarkerOnLeave(event, row);
  row.ondrop = async event => {
    if (!valid(event) || event.dataTransfer.getData(threadDrag.type) !== threadDrag.source.token) return;
    event.preventDefault(); event.stopPropagation();
    const source = threadDrag.source;
    const from = currentDraggedThread(source.threadId, source.projectId), to = currentDraggedThread(thread.id, projectId);
    const below = after(event); clearThreadDrag();
    if (!from || !to) return;
    try { await reorderThread(from, to, below, source.options); } catch (error) { if (source.options === state.options) showError(error); }
  };
}
function moveThreadRow(group, row, before) {
  if (before === row || before === row.nextSibling) return;
  if (group.moveBefore) group.moveBefore(row, before);
  else {
    const focused = row.contains(document.activeElement) ? document.activeElement : null;
    group.insertBefore(row, before);
    focused?.focus({ preventScroll: true });
  }
}
async function reorderThread(source, target, after, options = state.options) {
  if (!state.connected || options !== state.options || !source.projectId || source.projectId !== target.projectId || source.id === target.id || state.pinnedIds.has(source.id) !== state.pinnedIds.has(target.id)) return;
  const search = $('search').value.trim().toLowerCase();
  if (search && matchesThreadTitle(source, search) !== matchesThreadTitle(target, search)) return;
  const machine = accessKey(); const projectId = source.projectId;
  const key = threadOrderKey(projectId, machine);
  if (threadDrag.orderPending.has(key)) return;
  const members = sortProjectThreads([...sidebarThreads(search, true).values()].filter(thread => thread.projectId === projectId), projectId);
  if (![source.id, target.id].every(id => members.some(thread => thread.id === id))) return;
  const saved = preferences.threadOrders[machine]?.[projectId] || [];
  const known = new Set(saved); const ids = [...saved];
  for (let index = 0; index < members.length; index++) {
    if (known.has(members[index].id)) continue;
    const nextKnown = members.slice(index + 1).find(thread => known.has(thread.id));
    ids.splice(nextKnown ? ids.indexOf(nextKnown.id) : ids.length, 0, members[index].id);
  }
  const next = ids.filter(id => id !== source.id);
  next.splice(next.indexOf(target.id) + (after ? 1 : 0), 0, source.id);
  if (ids.every((id, index) => next[index] === id)) return;
  const cutoff = Math.max(preferences.threadOrderCutoffs[machine]?.[projectId] || 0, ...members.map(thread => Number.isSafeInteger(thread.createdAt) && thread.createdAt >= 0 ? thread.createdAt : 0));
  const pending = { order: { machine, projectId, ids: next, cutoff }, previousIds: [] };
  const projectRows = () => $('threads').querySelector(`[data-project-id="${CSS.escape(projectId)}"] .project-threads`);
  threadDrag.orderPending.set(key, pending);
  let savedOrder = false;
  try {
    const rows = projectRows();
    if (rows) {
      const buttons = [...rows.querySelectorAll('.thread')];
      pending.previousIds = buttons.map(button => button.dataset.threadId);
      for (const button of buttons) button.draggable = false;
      const from = buttons.find(button => button.dataset.threadId === source.id)?.parentElement;
      const to = buttons.find(button => button.dataset.threadId === target.id)?.parentElement;
      if (from && to) moveThreadRow(rows, from, after ? to.nextSibling : to);
    }
    await api.savePreferences({ threadOrder: pending.order });
    preferences.threadOrders[machine] = { ...preferences.threadOrders[machine], [projectId]: next };
    preferences.threadOrderCutoffs[machine] = { ...preferences.threadOrderCutoffs[machine], [projectId]: cutoff };
    savedOrder = true;
  } finally {
    threadDrag.orderPending.delete(key);
    if (machine === accessKey()) {
      const rows = projectRows();
      const buttons = [...(rows?.querySelectorAll('.thread') || [])];
      for (const button of buttons) button.draggable = state.connected;
      if (!savedOrder && buttons.length) {
        const byId = new Map(buttons.map(button => [button.dataset.threadId, button.parentElement]));
        let before = buttons.at(-1).parentElement.nextSibling;
        for (const id of pending.previousIds.slice().reverse()) {
          const row = byId.get(id);
          if (!row) continue;
          moveThreadRow(rows, row, before);
          before = row;
        }
      }
    }
  }
}
function bindThreadDrop(target, projectId) {
  const valid = event => state.connected && threadDrag.source && threadDrag.source.options === state.options && event.dataTransfer?.types.includes(threadDrag.type) && threadDrag.source.projectId !== projectId && (!projectId || projects.data.some(project => project.id === projectId));
  target.ondragover = event => {
    if (!valid(event)) return;
    event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'move';
    setThreadDropMarker(target, 'drop-target');
  };
  target.ondragleave = event => clearThreadDropMarkerOnLeave(event, target);
  target.ondrop = async event => {
    if (!valid(event) || event.dataTransfer.getData(threadDrag.type) !== threadDrag.source.token) return;
    event.preventDefault(); event.stopPropagation();
    const source = threadDrag.source;
    const thread = currentDraggedThread(source.threadId, source.projectId);
    clearThreadDrag();
    if (!thread) return;
    try { await moveThreadToProject(thread, projectId, source.options); } catch (error) { showError(error); }
  };
}
async function moveThreadToProject(thread, projectId, options = state.options) {
  if (projectId && identityProvider(projectId) !== threadProvider(thread)) throw new Error('Choose a project belonging to this chat’s agent.');
  if (!state.connected || options !== state.options || (thread.projectId || null) === projectId || projectId && !projects.data.some(project => project.id === projectId)) return;
  const key = queueKey(thread.id);
  if (threadDrag.pending.has(key)) return;
  threadDrag.pending.add(key);
  try {
    await rpc('thread/metadata/update', { threadId: thread.id, projectId: projectId || '' });
    if (options !== state.options) return;
    if (projectId) projects.collapsed.delete(projectId);
    applyProject(thread.id, projectId);
    await loadThreads().catch(showError);
    if (options === state.options && !state.threads.some(entry => entry.id === thread.id)) { state.threads.unshift(thread); renderThreads(); }
  } finally { threadDrag.pending.delete(key); }
}
$('move-conversation').onclick = () => {
  if (!state.contextThread || !state.connected) return;
  state.moving = { thread: state.contextThread, options: state.options };
  $('conversation-project').replaceChildren(new Option('No project', ''));
  for (const project of projects.data) $('conversation-project').add(new Option(project.name, project.id));
  $('conversation-project').value = state.contextThread.projectId || '';
  $('move-project-error').textContent = ''; $('move-project-dialog').showModal();
};
$('cancel-move-project').onclick = () => $('move-project-dialog').close();
$('move-project-form').onsubmit = async event => {
  event.preventDefault();
  const target = state.moving; const projectId = $('conversation-project').value || null;
  if (!target || target.options !== state.options || !state.connected || $('save-move-project').disabled) return;
  if (projectId && !projects.data.some(project => project.id === projectId)) return;
  $('save-move-project').disabled = true; $('move-project-error').textContent = '';
  try {
    await moveThreadToProject(target.thread, projectId, target.options);
    if (target.options !== state.options) return;
    $('move-project-dialog').close();
  } catch (error) { if (target.options === state.options) $('move-project-error').textContent = error.message; }
  finally { $('save-move-project').disabled = false; }
};
async function fillScheduleSharing() {
  if (!api.scheduleSharing) return;
  const generation = schedules.settingsGeneration = (schedules.settingsGeneration || 0) + 1;
  const value = await api.scheduleSharing();
  if (schedules.settingsGeneration !== generation) return;
  $('share-schedules').checked = value.enabled;
  $('schedule-host').value = value.host; $('schedule-port').value = value.port; $('schedule-key').value = value.key;
  $('schedule-folder').value = value.folder || '~/.local/share/remote-codex/schedule-sync';
  $('sync-schedules').disabled = !value.enabled;
  $('schedule-sync-status').textContent = !value.enabled ? 'Sharing off' : value.error ? `Waiting to sync · ${value.error}` : value.connected ? `Connected · ${value.host}` : 'Connecting to schedule storage…';
  $('schedule-resolved-folder').hidden = true;
  $('schedule-folder-size').textContent = value.enabled ? 'Checking…' : '—';
  if (!value.enabled || !api.scheduleStorage) return;
  try {
    const info = await api.scheduleStorage();
    if (schedules.settingsGeneration !== generation) return;
    $('schedule-folder-size').textContent = (info.complete ? '' : 'At least ') + formatStorageSize(info.bytes);
    $('schedule-resolved-folder').textContent = info.directory; $('schedule-resolved-folder').hidden = false;
  } catch (error) { if (schedules.settingsGeneration === generation) $('schedule-folder-size').textContent = `Unavailable · ${error.message}`; }
}
function formatStorageSize(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('Invalid folder size reported by server.');
  const unit = Math.min(4, Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)));
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(bytes / 1024 ** unit)} ${['B', 'KB', 'MB', 'GB', 'TB'][unit]}`;
}
async function refreshAndroidCompanionIssue() {
  const issue = $('android-companion-issue');
  const { androidCompanionIssue } = await api.settings();
  issue.textContent = androidCompanionIssue ? `Android companion · ${androidCompanionIssue}` : '';
  issue.hidden = !androidCompanionIssue;
}
function openSettings() {
  machineView?.refresh();
  fillSettings(state.options); $('settings-error').textContent = '';
  fillScheduleSharing().catch(showError);
  void showLogo();
  if (!api.mobile) refreshAndroidCompanionIssue().catch(showError);
  $('settings-dialog').showModal();
}
$('history-sync-interval').onchange = async () => {
  const control = $('history-sync-interval');
  control.disabled = true;
  try { await savePreferences({ historySyncMinutes: Number(control.value) }); }
  catch (error) { $('schedule-sync-status').textContent = error.message; }
  finally { control.value = String(preferences.historySyncMinutes ?? 10); control.disabled = false; }
};
$('schedule-sharing-form').onsubmit = async event => {
  event.preventDefault();
  $('save-schedule-sharing').disabled = true;
  try {
    await api.saveScheduleSharing({ enabled: $('share-schedules').checked, host: $('schedule-host').value, port: Number($('schedule-port').value), key: $('schedule-key').value, folder: $('schedule-folder').value });
    await fillScheduleSharing(); await refreshSchedules();
  } catch (error) { $('schedule-sync-status').textContent = error.message; }
  finally { $('save-schedule-sharing').disabled = false; }
};
$('sync-schedules').onclick = async () => {
  $('sync-schedules').disabled = true;
  try { await api.syncSchedules(); await fillScheduleSharing(); await refreshSchedules(); }
  catch (error) { $('schedule-sync-status').textContent = error.message; }
  finally { $('sync-schedules').disabled = !$('share-schedules').checked; }
};
$('connection-mode').onchange = settingsMode;
$('open-settings').onclick = openSettings;
$('close-settings').onclick = () => $('settings-dialog').close();
$('settings-done').onclick = () => $('settings-dialog').close();
$('dismiss-error').onclick = dismissError;
$('browse-key').onclick = async () => { try { const key = await api.chooseKey(); if (key) { $('key').value = key; updateSettingsActions(); } } catch (error) { showError(error); } };
$('settings-form').addEventListener('input', updateSettingsActions);
$('settings-form').addEventListener('change', updateSettingsActions);
$('settings-form').onsubmit = async event => {
  event.preventDefault();
  if (state.connected && !connectionSettingsChanged()) { $('settings-dialog').close(); return; }
  await connect(settingsConnectionOptions());
};
$('connect').onclick = async () => { try { await connect(await api.settings()); } catch (error) { showError(error); } };
$('new-chat').onclick = resetThread;
$('retry-writer').onclick = async () => {
  const threadId = state.thread?.id;
  if (!threadId || composerSending() || state.loading) return;
  const key = queueKey(threadId), operation = { ready: ensureWritable(threadId) };
  composerSends.set(key, operation); updateBusy();
  try { await operation.ready; } catch (error) { showError(error, { threadId }); }
  finally { if (composerSends.get(key) === operation) composerSends.delete(key); updateBusy(); }
};
$('composer').onsubmit = send;
$('mark-unread').onclick = () => markUnread(state.contextThread);
$('unread-shortcut').textContent = navigator.platform.includes('Mac') ? 'U · ⌘⇧U' : 'U · Ctrl+Shift+U';
$('mark-unread').setAttribute('aria-keyshortcuts', navigator.platform.includes('Mac') ? 'U Meta+Shift+U' : 'U Control+Shift+U');
$('clone-conversation').onclick = () => cloneConversation(state.contextThread);
$('archive-conversation').onclick = () => archiveConversation(state.contextThread);
async function dismissMessageEdit() {
  const target = state.messageEdit;
  if (!target || resending()) return;
  if (!target.uncertain && !target.stale) clearDraft(target.draftTarget, undefined, target.autosave ?? undefined);
  closeMessageEdit({ focus: true, save: target.stale }); updateBusy();
  if (target?.uncertain && target.options === state.options && state.thread?.id === target.thread.id && state.connected) {
    try {
      await openThread(target.thread);
      if (target.options === state.options && state.thread?.id === target.thread.id && !state.items.has(target.itemId) && api.editDrafts) {
        showError('Your edit draft is saved. Right-click the conversation and choose Recover edit drafts.');
      }
    }
    catch (error) { showError(error); }
  }
}
$('recover-edit-drafts').onclick = async () => {
  const thread = state.contextThread, options = state.options;
  $('thread-menu').hidden = true;
  if (!thread || !api.editDrafts) return;
  try {
    const saved = await api.editDrafts(thread.id);
    if (options !== state.options || thread !== state.contextThread) return;
    const picker = $('edit-drafts-picker'), input = $('edit-drafts-text'), copy = $('copy-edit-draft'), status = $('edit-drafts-status');
    picker.replaceChildren(...saved.map((draft, index) => new Option(new Date(draft.updatedAt).toLocaleString(), index)));
    picker.hidden = saved.length < 2;
    input.hidden = copy.hidden = !saved.length;
    picker.onchange = () => {
      input.value = saved[Number(picker.value)]?.text ?? '';
      copy.disabled = !input.value;
      status.textContent = !saved.length ? 'No saved edit drafts.' : input.value ? '' : 'This draft has no text.';
    };
    picker.onchange();
    if (!$('edit-drafts-dialog').open) $('edit-drafts-dialog').showModal();
  } catch (error) { showError(error); }
};
$('close-edit-drafts').onclick = () => $('edit-drafts-dialog').close();
$('copy-edit-draft').onclick = async () => {
  try {
    await api.copyText($('edit-drafts-text').value);
    $('edit-drafts-status').textContent = 'Copied';
  } catch { $('edit-drafts-status').textContent = 'Could not copy the draft.'; }
};
$('cancel-message-edit').onclick = dismissMessageEdit;
$('edited-message').oninput = scheduleMessageEditDraft;
$('edit-message-form').onkeydown = event => {
  if (event.key !== 'Escape' || event.isComposing || resending()) return;
  event.preventDefault(); event.stopPropagation();
  void dismissMessageEdit();
};
$('edit-message-form').onsubmit = async event => {
  event.preventDefault();
  const target = state.messageEdit; const text = $('edited-message').value.trim();
  if (!target || target.uncertain || !text && !target.attachmentCount) return;
  saveMessageEdit(false, true);
  await resendMessage(target, text);
};
$('rename-conversation').onclick = openRename;
$('cancel-rename').onclick = () => $('rename-dialog').close();
$('rename-form').onsubmit = async event => {
  event.preventDefault();
  const target = state.renaming;
  const name = $('conversation-name').value.trim();
  if (!name || !target || target.machine !== accessKey() || !state.connected) return;
  $('save-rename').disabled = true;
  try {
    await rpc('thread/name/set', { threadId: target.thread.id, name });
    if (target.machine === accessKey()) {
      const group = activeHandoff(target.thread.id);
      if (group) saveHandoff(sessionLinks(), { ...group, name });
      applyName(target.thread.id, name); $('rename-dialog').close();
    }
  } catch (error) { showError(error); } finally { $('save-rename').disabled = false; }
};

$('attach-images').onclick = async () => {
  if (!api.pickImage) return $('image-files').click();
  const options = state.options, selection = state.selection;
  try {
    const photo = await api.pickImage();
    if (!photo || options !== state.options || selection !== state.selection || composerSending() || state.loading) return;
    if (state.images.length >= 10 || state.images.reduce((total, entry) => total + entry.size, photo.size) > 600 * 1024) throw new Error('Attach up to 600 KiB of photos per mobile message.');
    state.images.push(photo); renderImages(); updateBusy();
  } catch (error) { showError(error); }
};
$('image-files').onchange = () => { addImages($('image-files').files); $('image-files').value = ''; };
$('prompt').addEventListener('paste', event => {
  const files = [...(event.clipboardData?.files || [])];
  if (files.length) { event.preventDefault(); addImages(files); }
});
for (const type of ['dragover', 'drop']) document.addEventListener(type, event => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  if (type === 'drop' && event.target.closest('main') && !document.querySelector('dialog[open]')) addImages(event.dataTransfer.files);
});
$('permissions').onchange = () => {
  localStorage.setItem(accessKey(), $('permissions').value);
  workflowAccessRevision++;
  for (const id of workflows.keys()) endWorkflow(id, 'Stopped · permissions changed');
  for (const queue of state.queues.values()) {
    if (queue.machine !== accessKey() || queue.paused && !queue.retry && !queue.interruptionPause) continue;
    if (queue.retry || queue.messages.some(message => message.workflowShortcut)) {
      pauseQueue(queue, 'permissions-changed').catch(threadErrorHandler(queue.thread.id));
    }
  }
};
function accessKey() {
  if (state.options?.machine) return state.options.machine;
  if (state.options?.provider && state.options.provider !== 'codex') throw new Error('Missing agent connection identity.');
  return 'access:' + (isLocal() ? 'local' : `${state.options?.host || ''}:${state.options?.port || 22}`);
}
function savedAccess() {
  const saved = localStorage.getItem(accessKey());
  return ['read-only', 'workspace-write', 'danger-full-access'].includes(saved) ? saved : 'workspace-write';
}
function restoreAccess() {
  $('permissions').value = savedAccess();
}
$('prompt').oninput = () => {
  automaticNewChatModel = null;
  const text = $('prompt').value;
  restoreComposerReasoning();
  slash.dismissed = null; slash.index = 0; slash.skillOnly = false;
  scheduleComposerDraft();
  cacheDraftIndicator(drafts.target, Boolean(text.trim() || state.images.length));
  if (($('send').type === 'button') !== canStopTurn()) updateSendButton();
  if (text.startsWith('/') || !$('slash-menu').hidden) updateSlash();
};
$('prompt').addEventListener('blur', () => saveComposerDraft());
$('prompt').onkeydown = promptKeydown;
$('prompt').addEventListener('keyup', event => { if (event.key.toLowerCase() === 'u') cancelPromptUnreadHold(); });
$('prompt').addEventListener('blur', cancelPromptUnreadHold);
$('plan-mode').onclick = () => { modes.plan = false; if (state.thread) modes.threads.set(state.thread.id, false); updateBusy(); };
$('model').onchange = () => {
  automaticNewChatModel = null;
  const next = identityProvider($('model').value);
  agents.handoff = state.thread && !api.mobile && next !== threadProvider(state.thread) && handoffAgents.has(next) && handoffAgents.has(threadProvider(state.thread))
    ? { id: state.thread.id, provider: next } : null;
  const provider = selectedProvider();
  if (!state.thread && (provider !== agents.current || projects.selected && identityProvider(projects.selected) !== provider)) {
    changeDraftProvider(projectAtPath($('workspace').value.trim(), provider)?.id ?? null);
    renderThreads();
  }
  syncComposerAgent(); updateEfforts(); usage.threads.delete(state.thread?.id); updateBusy();
};
$('workspace').oninput = () => { automaticNewChatModel = null; $('thread-path').textContent = $('workspace').value; projects.selected = projectAtPath($('workspace').value.trim())?.id || null; changeDraftWorkspace(); };
$('composer').addEventListener('change', event => {
  if (event.target === $('speed')) { automaticNewChatModel = null; return; }
  if (event.target === $('send-time') || event.target === $('send-repeat')) {
    setSendTime($('send-time').value, $('send-repeat').value);
    if (automaticNewChatModel && !state.thread) {
      automaticNewChatModel.sendTime = $('send-time').value;
      automaticNewChatModel.repeatHours = $('send-repeat').value;
    }
  } else automaticNewChatModel = null;
  if (event.target === $('effort')) {
    reasoning.draftBase = null;
    const machine = accessKey(), provider = selectedProvider(), model = $('model').value;
    rememberReasoning(reasoningKey(machine, provider), event.target.value);
    rememberReasoning(modelReasoningKey(machine, provider, composerReasoningModel(provider, model)?.model ?? model), event.target.value);
    if (state.thread && reasoning.scope !== null) rememberReasoning(reasoning.scope, event.target.value);
    if (!state.thread) reasoning.draftEffort = event.target.value;
  }
  saveComposerDraft();
});
function saveOpenDrafts() {
  flushPinCacheSave();
  saveComposerDraft();
  const queueSaved = !$('edit-queue-dialog').open || saveEditorDraft(state.queueEdit?.draftTarget, $('queued-text').value);
  saveMessageEdit();
  const scheduleSaved = !$('edit-schedule-dialog').open || saveScheduledDraft();
  const openKey = state.messageEdit && editorDraftKey(state.messageEdit.draftTarget);
  let editsSaved = true;
  for (const [key, { unsaved }] of editorDrafts) {
    if (unsaved && (key === openKey || !saveEditorDraft(unsaved.target, unsaved.text))) editsSaved = false;
  }
  return !drafts.dirty && queueSaved && scheduleSaved && editsSaved;
}
addEventListener('beforeunload', saveOpenDrafts);
$('refresh').onclick = () => refreshProjects().catch(showError);
$('more-threads').onclick = () => loadMoreConversations($('more-threads'));
$('search').oninput = () => {
  clearTimeout(searchTimer);
  clearThreadDrag();
  if (!state.connected) { renderThreads(); return; }
  const term = $('search').value.trim();
  if (!term && state.threadSearch) {
    state.threads = searchCatalog;
    state.threadSearch = null;
  }
  state.listGeneration++;
  $('search-progress').hidden = false;
  renderThreads();
  const search = () => loadThreads().catch(showError);
  if (term) searchTimer = setTimeout(search, 250);
  else search();
};
$('send').onclick = event => { if (canStopTurn()) { event.preventDefault(); return stopTurn(); } };
function loadOlderTurns() {
  const { selection, thread, turnCursor } = state;
  if (!state.connected || !thread || !turnCursor || state.loading) return Promise.resolve();
  if (state.olderHistory?.selection === selection) return state.olderHistory.promise;
  const operation = { selection }; state.olderHistory = operation;
  const current = () => state.olderHistory === operation && state.selection === selection && state.connected && state.turnCursor === turnCursor;
  $('older-turns').disabled = true;
  operation.promise = (async () => { try {
    const result = await readTimelinePage({ threadId: thread.id, cursor: turnCursor, limit: olderTurnStep, sortDirection: 'desc', itemsView: 'full' });
    if (!current()) return;
    if (historyReset(state.historyView, pageHistoryEpoch(result))) return openThread(thread, true);
    const height = $('timeline').scrollHeight, top = $('timeline').scrollTop;
    const anchor = timelineView.reading || pinnedMessages.context?.querySelector('.message');
    const anchorTop = anchor?.isConnected && anchor.checkVisibility() ? anchor.getBoundingClientRect().top : null;
    const turns = new Map([...result.data].reverse().map(turn => [turn.id, turn]));
    for (const turn of result.data) {
      const cached = state.historyView?.turns.get(turn.id);
      const merged = cached ? mergeHistoryTurn(turn, cached) : turn;
      turns.set(turn.id, merged);
      const first = cached?.items?.[0];
      const record = first?.id.startsWith('pending-') && state.items.get(first.id);
      const prompt = record && confirmedHistoryPrompt(record, merged);
      if (prompt) {
        adoptPendingPrompt(record, prompt);
        if (!turn.items.includes(prompt)) renderItem(prompt, false, turn.id, $('messages'), true);
      }
      if (prompt === null) {
        if (state.messageEdit?.record === record) closeMessageEdit({ save: true });
        restoreSuppressedPrompt(record);
        record.element.remove();
        state.items.delete(first.id);
      }
      const prefix = turn.historyStartRowId != null && cached?.items?.filter(item => item.historyRowId < turn.historyStartRowId);
      renderHistoryTurn(prefix?.length ? { ...turn, items: [...prefix, ...turn.items] } : turn, true);
      if (record && prompt === undefined && record.container === $('messages')) moveThreadRow(record.container, record.element, record.container.firstChild);
    }
    if (state.historyView?.threadId === state.thread.id) {
      for (const [id, turn] of state.historyView.turns) if (!turns.has(id)) turns.set(id, turn);
      state.historyView.turns = turns;
    }
    state.turnCursor = result.nextCursor;
    refreshFind();
    cacheOfflineHistory(state.thread);
    $('older-turns').hidden = !result.nextCursor;
    if (anchorTop !== null && anchor.isConnected && anchor.checkVisibility()) $('timeline').scrollTop += anchor.getBoundingClientRect().top - anchorTop;
    else $('timeline').scrollTop = top + $('timeline').scrollHeight - height;
  } catch (error) {
    if (current()) throw error;
  } finally { if (state.olderHistory === operation) { state.olderHistory = null; $('older-turns').disabled = false; updateBusy(); } } })();
  return operation.promise;
}
$('older-turns').onclick = () => loadOlderTurns().catch(showError);
let autoOlderTurnsAttempt;
function preloadOlderTurns() {
  const { selection, turnCursor } = state;
  if (!state.connected || state.loading || !state.thread || !turnCursor || state.olderHistory || pinnedMessages.jumping || $('older-turns').hidden
      || $('timeline').scrollTop > olderTurnPreloadDistance
      || autoOlderTurnsAttempt?.selection === selection && autoOlderTurnsAttempt.turnCursor === turnCursor) return;
  autoOlderTurnsAttempt = { selection, turnCursor };
  loadOlderTurns().catch(error => { if (state.selection === selection) showError(error); });
}
document.querySelectorAll('[data-prompt]').forEach(button => { button.onclick = () => { $('prompt').value = button.dataset.prompt; $('prompt').focus(); }; });
function conversationShortcut(event) {
  if (machineView?.current() === false || event.defaultPrevented) return;
  if ((event.metaKey || event.ctrlKey) && event.key === 'n') {
    event.preventDefault();
    if (!state.connecting && !state.sending && !state.commandBusy) resetThread();
  } else unreadShortcut(event);
}
document.addEventListener('keydown', conversationShortcut);
$('threads').addEventListener('keydown', conversationArrow);
$('threads').addEventListener('pointerdown', event => {
  if (event.isPrimary && event.button === 0 && event.target.closest('.thread:not(:disabled)')) {
    if (!event.ctrlKey) nextThreadNavigation();
    // All machine rows live in the primary document.
    threadPress?.listeners.abort();
    const press = threadPress = { pointerId: event.pointerId, options: state.options, listeners: new AbortController() };
    const owner = event.currentTarget.ownerDocument.defaultView;
    const watch = { capture: true, signal: press.listeners.signal };
    owner.addEventListener('pointerup', up => {
      // Keep the pressed row through the click that follows pointerup.
      if (press.pointerId === up.pointerId) setTimeout(() => releaseThreadPress(press), 0);
    }, watch);
    owner.addEventListener('pointercancel', cancel => {
      if (press.pointerId === cancel.pointerId) releaseThreadPress(press);
    }, watch);
    owner.addEventListener('blur', () => releaseThreadPress(press), { signal: watch.signal });
  }
}, true);
globalThis.addEventListener('pointerup', event => {
  const disclosure = disclosurePress;
  if (disclosure?.pointerId === event.pointerId) setTimeout(() => finishDisclosurePress(disclosure), 0);
}, true);
globalThis.addEventListener('pointercancel', event => {
  if (disclosurePress?.pointerId === event.pointerId) finishDisclosurePress(disclosurePress);
}, true);
$('threads').addEventListener('dragstart', () => releaseThreadPress(threadPress));
globalThis.addEventListener('blur', () => finishDisclosurePress(disclosurePress));
document.addEventListener('pointerdown', event => {
  if (!event.isPrimary || event.button !== 0 || event.ctrlKey || event.target.closest('button, select')) return;
  if ((openingConversation() || pendingThreadSelection) && $('composer').contains(event.target)) return;
  if (event.target.closest('summary')) {
    if (event.target.closest('#timeline')) {
      finishDisclosurePress(disclosurePress);
      const press = { pointerId: event.pointerId, navigation: threadNavigation, selection: timelineSelection() };
      press.finished = new Promise(resolve => { press.release = resolve; });
      disclosurePress = press;
    }
    return;
  }
  if (event.target.closest('#timeline, textarea, input:not([type]), input[type="text"], input[type="search"], [contenteditable="true"]')) nextThreadNavigation();
}, true);
document.addEventListener('selectionchange', cancelNavigationForDisclosureSelection);
document.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.isComposing || event.keyCode === 229) return;
  const editor = event.target?.closest?.('dialog[open] textarea, #edit-message-form textarea');
  if (!editor?.form || editor.disabled || editor.readOnly) return;
  event.preventDefault();
  if (event.repeat) return;
  const submit = editor.form.querySelector('button[type="submit"],input[type="submit"]');
  if (submit && !submit.matches(':disabled') && !submit.hidden) editor.form.requestSubmit(submit);
});
globalThis.addEventListener('focus', acknowledgeVisibleThread);
globalThis.addEventListener('focus', () => { if (usage.timer && state.connected && machineView?.current() !== false && Date.now() - usage.updatedAt > 60000) refreshUsage(); });
globalThis.addEventListener('focus', () => {
  if (usage.timer) refreshSchedules().catch(showError);
  if (usage.timer && state.connected && !isLocal() && state.options?.sharedServer && !state.connecting && !state.loading && !state.sending && !state.commandBusy) refreshProjects().catch(showError);
});
document.addEventListener('visibilitychange', acknowledgeVisibleThread);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshScheduledTimes(); });
for (const event of ['online', 'offline']) globalThis.addEventListener(event, () => trace('network.' + event, { connected: state.connected }));
document.addEventListener('close', acknowledgeVisibleThread, true);
$('timeline').addEventListener('scroll', acknowledgeVisibleThread);
$('timeline').addEventListener('pointerdown', acknowledgeVisibleThread);
$('timeline').addEventListener('wheel', acknowledgeVisibleThread, { passive: true });
$('timeline').addEventListener('keydown', event => { if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) acknowledgeVisibleThread(event); });
function readTimelineDiff(event) {
  const entry = event.target.closest?.('.changed-file-entry[open]');
  if (entry) setTimelineFollowing(false, entry);
  else if (timelineView.reading) setTimelineFollowing(false);
}
$('timeline').addEventListener('pointerdown', readTimelineDiff);
$('timeline').addEventListener('focusin', readTimelineDiff);
$('timeline').addEventListener('wheel', event => {
  readTimelineDiff(event);
  if (event.deltaY < 0 && !timelineView.reading) setTimelineFollowing(false);
  if (event.deltaY < 0 && $('timeline').scrollTop <= 0) preloadOlderTurns();
}, { passive: true });
$('timeline').addEventListener('scroll', () => {
  const top = $('timeline').scrollTop, selection = state.loading ? null : state.selection;
  const scrollingUp = selection !== null && selection === previousTimelineSelection && top < previousTimelineTop;
  previousTimelineTop = top; previousTimelineSelection = selection;
  if (!timelineView.reading && (!state.loading || state.historyView)) setTimelineFollowing(timelineAtBottom());
  if (scrollingUp && !(conversationFind && timelineView.reading)) preloadOlderTurns();
});
document.addEventListener('click', event => { if (!event.target.closest('#composer')) hideSlash(); $('thread-menu').hidden = true; $('project-menu').hidden = true; });
async function openConversationLink(threadId, context) {
  const navigation = nextThreadNavigation(), { selection, options } = state;
  if (!state.connected) throw new Error('Connect to Codex to open this conversation.');
  if (context?.machine && context.machine !== accessKey()) throw new Error('Open the link on the original conversation’s connection.');
  if (state.commandBusy || state.thread?.id === threadId && !state.historyLoadFailed) return;
  const listed = sidebarThreads($('search').value.trim().toLowerCase()).get(threadId);
  if (listed?.needsFolder) return openThread(listed);
  const current = () => navigation === threadNavigation && state.options === options && state.selection === selection && state.connected;
  let result;
  try { result = await readThreadForNavigation(threadId, navigation); }
  catch (error) { if (current()) throw error; return; }
  if (!current()) return;
  if (!matchesThreadRead(result, threadId)) throw new Error('Could not find the linked conversation.');
  if (state.thread?.id === result.thread.id && !state.historyLoadFailed) return;
  return openThread(result.thread, false, false, { prefetched: result });
}
async function openMessageLink(event) {
  const link = event.target.closest('a[href]');
  if (!link || event.defaultPrevented || event.button > 1 || event.type === 'auxclick' && event.button !== 1) return;
  event.preventDefault();
  const href = link.getAttribute('href'), context = linkContexts.get(link);
  const threadId = codexThreadLink.exec(href.trim())?.[1].toLowerCase();
  try {
    if (threadId) await openConversationLink(threadId, context);
    else await api.openLink(href, context);
  } catch (error) { showError(error); }
}
document.addEventListener('click', openMessageLink);
document.addEventListener('auxclick', openMessageLink);
document.addEventListener('contextmenu', async event => {
  const link = event.target.closest('a[href]');
  if (!link || event.defaultPrevented) return;
  event.preventDefault();
  try { await api.linkMenu(link.getAttribute('href'), linkContexts.get(link)); } catch (error) { showError(error); }
});
document.addEventListener('drop', event => { if (threadDrag.source && event.dataTransfer?.types.includes(threadDrag.type)) { event.preventDefault(); clearThreadDrag(); } });
document.addEventListener('drop', event => { if (queueDrag.source && event.dataTransfer?.types.includes(queueDrag.type)) { event.preventDefault(); clearQueueDrag(); } });
document.addEventListener('drop', event => { if (projectDrag.source && event.dataTransfer?.types.includes(projectDrag.type)) { event.preventDefault(); clearProjectDrag(); } });
document.addEventListener('keydown', event => { if (event.key === 'Escape') { hideSyncTooltip(); filePathMenu.hidePopover(); $('thread-menu').hidden = true; $('project-menu').hidden = true; clearProjectDrag(); } });
function joinMachines(options) {
  if (machineId === 'primary') window.machineWorkspaceHost = machineWorkspace(options.machineProfiles, api);
  const host = window.parent.machineWorkspaceHost;
  if (machineId !== 'primary') $('threads').addEventListener('keydown', conversationShortcut);
  machineView = host.register(machineId, {
    window, api, setup: setupMachineSettings, openSettings,
    nodes: new Map(['search-progress', 'threads', 'more-threads'].map(key => [key, $(key)])),
    list: $('conversation-list'), search: $('search'), dialog: $('settings-dialog'),
    shortcutDialog: $('shortcut-approval'),
    focus() { refreshTurnTimer(); refreshUsage(); window.focus(); },
    currentThread: () => state.thread && { ...sidebarThread(state.thread), cwd: state.thread.cwd },
    threadTitle: displayedTitle,
    canNavigate: () => !state.commandBusy && !state.connecting && (state.connected || canUseOffline()),
    openThread: selectSidebarThread,
    prepareRemoval() {
      if (connectionBusy() || state.connecting || state.recovering || workflows.size) throw new Error('Finish or stop running tasks before removing this machine.');
      if (!saveOpenDrafts()) throw new Error('Could not save all drafts. The machine was kept. Retry after saving your drafts.');
    },
    dispose: () => { removeEventListener('beforeunload', saveOpenDrafts); api.dispose(); }
  });
}
async function init() {
  if (!api) { showError('Open Remote as a desktop app to connect to Codex.'); return; }
  api.onNotification(handleNotification);
  const options = await api.settings();
  state.options = options;
  if (options.machineProfiles && !api.mobile) joinMachines(options);
  const saved = await api.preferences();
  Object.assign(preferences, saved); applyTheme(preferences.theme);
  restoreSidebar();
  if (state.sidebarPreview) { restoreUnread(); renderThreads(); }
  renderShortcuts(); renderShortcutSaveStatus(preferences.shortcutMoveQueued);
  if (canUseOffline()) {
    connectionLabels();
    $('workspace').value = options.cwd;
    $('thread-path').textContent = options.cwd;
    if (api.mobile) await openSavedThread();
    if (!state.thread) activateComposerDraft(true);
  }
  if (api.mobile) document.body.classList.add('started');
  await restoreQueues();
  await refreshSchedules();
  agents.available = await api.providers();
  fillSettings(options);
  if (options.settingsError) {
    state.options = options; connectionLabels(); status('Not connected');
    $('settings-error').textContent = options.settingsError;
    if (!$('settings-dialog').open) $('settings-dialog').showModal();
    showError(options.settingsError);
  } else if (machineView?.automatic() === false) {
    connectionLabels(); status('Not connected');
  } else await connect(options);
  usage.timer = setInterval(() => {
    if (!state.connected && machineView?.automatic() && !state.connecting && !state.options?.settingsError &&
        !$('settings-dialog').open && !state.options.agents?.every(agent => !agent.enabled)) {
      connect(state.options).catch(showError);
    }
    if (document.hidden) return;
    refreshScheduledTimes();
    pollUsage();
  }, 60000);
}
if (api?.mobile) window.remoteCodexConnect = () => connect(state.options);
init().catch(showError);
