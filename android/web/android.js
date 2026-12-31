(() => {
  const bridge = window.remoteAndroid;
  if (!window.remoteCodexMobile || !bridge) return;
  const read = (key, fallback) => {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  };
  const write = (key, value) => localStorage.setItem(key, JSON.stringify(value));
  // Keep image data in input and rebuild matching previews when a queue is restored.
  function compactImages(message) {
    if (!message.images?.length) return message;
    const parts = message.input.filter(part => part.type === 'image');
    return { ...message, images: message.images.map(({ url, ...image }, i) =>
      url === parts[i]?.url ? image : { ...image, url }) };
  }
  let routerEnabled = false;
  const workflowChecks = new Map();
  const agent = { id: 'codex', name: 'Codex', enabled: true, available: true, connected: false };
  let profile = read('android-profile', { mode: 'ssh', sharedServer: true, host: 'Shared Codex server', port: 22, cwd: '/', machine: 'access:android-unpaired', agents: [agent] });
  let sequence = 0, connected = false, active = true, attempted = false, configured = false, metadataTask = null, connectTask = null;
  let disconnectReason = null, retryTimer, failures = 0, connectedAt = null;
  const callbacks = new Map();
  const maxInFlight = 12;
  const maxRequestBytes = 1024 * 1024;
  const encoder = new TextEncoder();
  const scheduling = new Map();
  let scheduleSnapshot, scheduleRead = 0;
  const scheduleJournal = 'android-schedule-requests';
  const scheduleKey = async value => {
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  };
  async function compactScheduleJournal() {
    const old = read(scheduleJournal, []).filter(entry => entry.key.startsWith('['));
    if (!old.length) return;
    const keys = new Map(await Promise.all(old.map(async entry => [entry.key, await scheduleKey(entry.key)])));
    write(scheduleJournal, read(scheduleJournal, []).map(entry => ({ ...entry, key: keys.get(entry.key) || entry.key })));
  }
  const waiting = new Set();
  const drain = () => {
    for (const call of waiting) {
      if (callbacks.size >= maxInFlight) break;
      waiting.delete(call);
      call.start();
    }
  };
  let dictationChanged = null;
  const listeners = new Set();
  const emit = message => {
    for (const listener of listeners) listener(message);
  };
  const requestFailure = (message, sending) => {
    if (!sending) return new Error(message);
    return Object.assign(new Error('Send was not confirmed. Check the conversation before retrying.'), { sendUnconfirmed: true });
  };
  const serialize = (id, method, params) => {
    const line = JSON.stringify({ id, method, params });
    const limit = method === 'app/export' ? 2 * maxRequestBytes : maxRequestBytes;
    if (line.length > limit || encoder.encode(line).byteLength > limit) {
      throw Object.assign(new Error(`The request exceeds the ${limit / maxRequestBytes} MiB limit. Shorten it and try again.`), { requestNotSent: true });
    }
    return line;
  };
  const request = (method, params = {}, signal, onValidated) => {
    const id = ++sequence;
    if (method === 'setPin' || method === 'savePreferences') firstMetadata = null;
    const sending = method === 'rpc' && ['turn/start', 'turn/steer', 'thread/edit'].includes(params.method);
    let cancel;
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const line = serialize(id, method, params);
      onValidated?.();
      const start = () => {
        let due = Date.now() + 95000;
        const call = { resolve, reject, sending, local: method.startsWith('app/') && method !== 'app/connect' };
        const expire = () => {
          if (Date.now() > due + 5000) {
            // The page was asleep. The answer may be waiting to be delivered right after this.
            due = Date.now() + 10000;
            call.timer = setTimeout(expire, 10000);
            return;
          }
          callbacks.delete(id);
          if (method === 'app/connect' || method === 'initialize') tryAgain();
          reject(requestFailure('The shared server did not respond.', sending));
        };
        // A person may take their time with these.
        if (!['app/image', 'app/import', 'app/export', 'app/routerKey'].includes(method)) call.timer = setTimeout(expire, 95000);
        callbacks.set(id, call);
        if (method === 'app/router' && signal) {
          cancel = () => {
            if (!callbacks.delete(id)) return;
            clearTimeout(call.timer);
            reject(signal.reason);
            bridge.postMessage(JSON.stringify({ id: ++sequence, method: 'app/cancelRouter', params: { id } }));
          };
          signal.addEventListener('abort', cancel, { once: true });
        }
        try { bridge.postMessage(line); }
        catch (error) { callbacks.delete(id); clearTimeout(call.timer); reject(error); }
      };
      if (method.startsWith('app/') || callbacks.size < maxInFlight) { start(); return; }
      if (method === 'rpc' && params.method === 'turn/start' && !signal && !params.editToken) {
        reject(Object.assign(new Error('Waiting for a mobile send slot.'), { requestNotSent: true, queueRequired: true }));
        return;
      }
      const call = { start, reject };
      waiting.add(call);
      if (signal) {
        cancel = () => { if (waiting.delete(call)) reject(signal.reason); };
        signal.addEventListener('abort', cancel, { once: true });
      }
    }).finally(() => {
      if (cancel) signal.removeEventListener('abort', cancel);
      drain();
    });
  };
  let keepingAlive = false, workflowRequest;
  const draining = new Set();
  function workflowActivity(running, queues) {
    let needed = connected && running > 0;
    for (const queue of queues) {
      if (!connected || queue.machine !== profile.machine || queue.paused || !queue.messages.length) {
        draining.delete(queue);
      } else if (draining.has(queue) || queue.messages.some(message => message.workflowShortcut)) {
        needed = true;
      }
    }
    if (needed === keepingAlive) return;
    keepingAlive = needed;
    const pending = workflowRequest = request('app/workflow', { active: needed });
    pending.catch(error => {
      if (workflowRequest !== pending) return;
      keepingAlive = !needed;
      showError(error);
    });
  }
  const disconnected = (message, paused = false) => {
    if (disconnectReason !== null) return;
    message ||= 'The Android companion connection closed.';
    disconnectReason = message;
    for (const call of waiting) call.reject(Object.assign(new Error(message), { requestNotSent: true }));
    waiting.clear();
    connected = false;
    early.clear(); opening = null; firstMetadata = null;
    draining.clear();
    workflowActivity(0, []);
    for (const [id, call] of callbacks) {
      if (call.local) continue;
      callbacks.delete(id);
      clearTimeout(call.timer);
      call.reject(requestFailure(message, call.sending));
    }
    emit({ method: 'connection/closed', params: { message, ...(paused && { paused }) } });
  };
  // After connecting, the page asks for the models, the chat list and the last chat, one after the other. Over a phone's
  // connection every step takes a while. The questions are nearly the same each time, so those of last time go out together
  // at once, and the page finds the answers waiting.
  const early = new Map(), earlyMethods = ['model/list', 'collaborationMode/list', 'thread/list', 'thread/read', 'thread/turns/list'];
  let opening = null, firstMetadata = null;
  const earlyKey = ({ method, params, provider }) => JSON.stringify([method, params, provider ?? null]);
  const askEarly = () => {
    const scope = 'android-opening:' + profile.machine, chat = read('android-last-draft:' + profile.machine, null)?.threadId ?? null;
    const known = read(scope, []);
    early.clear();
    for (const { ofChat, ...call } of known) {
      if (ofChat && !chat) continue;
      if (ofChat) call.params = { ...call.params, threadId: chat };
      const answer = request('rpc', call);
      answer.catch(() => {});
      early.set(earlyKey(call), { answer, chat: ofChat ? chat : null, list: call.method === 'thread/list' });
    }
    // Several parts of the page want these at the start. One answer is enough for all of them.
    if (known.length) {
      const metadata = firstMetadata = refreshMetadata(), forget = () => { if (firstMetadata === metadata) firstMetadata = null; };
      metadata.then(() => setTimeout(forget, 3000), forget);
    }
    const current = opening = { chat, calls: new Map() };
    setTimeout(() => {
      if (opening !== current) return;
      opening = null;
      early.clear();
      const calls = [...current.calls.values()];
      if (connected && calls.some(call => call.method === 'thread/list')) write(scope, calls);
    }, 25000);
  };
  const noteOpening = call => {
    if (!opening || opening.calls.size >= 8 || !earlyMethods.includes(call.method) || call.params?.cursor || call.params?.searchTerm) return;
    const chat = call.params?.threadId;
    if (chat && chat !== opening.chat) return;
    opening.calls.set(earlyKey(call), { ...call, ...(chat && { params: { ...call.params, threadId: null }, ofChat: true }) });
  };
  // News about a chat makes an answer that is still waiting old.
  const outdate = ({ method = '', params }) => {
    const chat = params?.threadId ?? params?.thread?.id;
    if (chat) for (const [key, entry] of early) if (entry.chat === chat || entry.list && /^(thread|turn)\//.test(method)) early.delete(key);
  };
  // A phone loses its connection often: a weak signal, another network, a server that is busy. While the app is open it tries again.
  const tryAgain = () => {
    if (connectedAt !== null && Date.now() - connectedAt > 30000) failures = 0;
    connectedAt = null;
    clearTimeout(retryTimer);
    if (active) retryTimer = setTimeout(() => window.resumeRemoteAndroid(), [3000, 6000, 12000, 20000][Math.min(failures++, 3)]);
  };
  bridge.onmessage = event => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.notification) {
      if (message.notification.method === 'connection/closed') {
        disconnected(message.notification.params.message);
        if (message.notification.params.retry) tryAgain();
      }
      else if (message.notification.method === 'dictation/changed') dictationChanged?.(message.notification.params);
      else { outdate(message.notification); emit(message.notification); }
      return;
    }
    const callback = callbacks.get(message.id);
    if (!callback) return;
    callbacks.delete(message.id);
    clearTimeout(callback.timer);
    if (message.error) {
      if (message.retry) tryAgain();
      const error = requestFailure(message.error, callback.sending && (message.deliveryUnknown || /timed out|disconnected|connection changed/i.test(message.error)));
      if (message.deliveryUnknown) error.deliveryUnknown = true;
      if (message.requestNotSent) error.requestNotSent = true;
      callback.reject(error);
    }
    else callback.resolve(message.result);
  };
  const localPreferences = () => read('android-preferences', {});
  const cachedMetadata = () => read('android-metadata:' + profile.machine, { preferences: {}, pins: [] });
  async function loadMetadata(target) {
    const machine = target.machine, seeded = 'android-seeded:' + machine;
    if (target.seedMarkers && !read(seeded, false)) {
      const saved = localPreferences();
      const markers = [
        ...Object.entries(saved.conversationNotes?.[machine] || {}).filter(([, text]) => text.trim()).map(([id, text]) => ({ kind: 'note', id, value: text.trim() })),
        ...(saved.finishedThreads?.[machine] || []).map(id => ({ kind: 'finished', id, value: true }))
      ];
      // Keep the original phone copy. Seeding never replaces shared edits or deletions.
      for (let i = 0; i < markers.length; i += 32) {
        await request('seedMarkers', { machine, markers: markers.slice(i, i + 32) });
        if (!connected || target !== profile) throw new Error('Connection changed while sharing phone notes.');
      }
      write(seeded, true);
    }
    const value = await request('metadata');
    if (profile === target) write('android-metadata:' + machine, value);
    return value;
  }
  const refreshMetadata = () => {
    if (!connected) return Promise.resolve(cachedMetadata());
    if (firstMetadata) return firstMetadata;
    metadataTask ??= loadMetadata(profile).finally(() => { metadataTask = null; });
    return metadataTask;
  };
  const preferences = async () => ({ theme: 'system', startupProjects: {}, ...localPreferences(), ...(await refreshMetadata()).preferences });
  const draftKey = target => JSON.stringify([target.machine, target.kind, target.threadId || [target.cwd, target.projectId], target.itemId ?? null]);
  const draftRecord = target => {
    const record = read('android-draft:' + draftKey(target), { target });
    if (record.draft) record.draft.revision ??= 'legacy';
    return record;
  };
  const draft = target => draftRecord(target).draft;
  const storeDraft = (target, record) => {
    const key = 'android-draft:' + draftKey(target);
    if (record.draft || record.pending?.length) write(key, record);
    else localStorage.removeItem(key);
  };
  const saveDraft = (target, patch) => {
    const record = draftRecord(target);
    const revision = crypto.randomUUID();
    storeDraft(target, { ...record, target, draft: { images: [], ...record.draft, ...patch, revision, recovery: undefined } });
    write('android-last-draft:' + target.machine, target);
    return revision;
  };
  const clearDraft = target => {
    storeDraft(target, { target, pending: draftRecord(target).pending });
    const last = read('android-last-draft:' + target.machine, null);
    if (last && draftKey(last) === draftKey(target)) {
      write('android-last-draft:' + target.machine, { ...target, kind: 'composer', itemId: null });
    }
  };
  const connect = () => {
    attempted = true;
    if (!configured || !active) return Promise.resolve({ connected: false, options: profile });
    if (connectTask) return connectTask;
    clearTimeout(retryTimer);
    disconnectReason = null;
    connectTask = (async () => {
      await request('app/connect');
      if (disconnectReason !== null) throw new Error(disconnectReason);
      const server = await request('initialize', { protocol: 1 });
      if (disconnectReason !== null) throw new Error(disconnectReason);
      if (!active) throw new Error('Open the app to connect.');
      profile = server;
      write('android-profile', server);
      connected = true;
      connectedAt = Date.now();
      askEarly();
      document.body.classList.toggle('mobile-archive', server.agents?.some(entry => entry.methods?.includes('thread/unarchive')) === true);
      document.body.classList.toggle('server-scheduling', server.serverScheduling === true);
      setTimeout(() => {
        if (!connected) return;
        emit({ method: 'conversations/synced', params: {} });
        emit({ method: 'scheduler/updated', params: {} });
      }, 500);
      return { connected: true, options: server };
    })().catch(error => {
      if (error.deliveryUnknown && disconnectReason !== null) throw new Error(disconnectReason);
      if (!error.deliveryUnknown) disconnectReason ??= error.message;
      throw error;
    }).finally(() => { connectTask = null; });
    return connectTask;
  };

  const router = () => openRouterClient({ defaultResponseRules, checkActions, previousActions, validResponseRules, workflowSystemPrompt }, routerRequest);
  const routerRequest = async (_, { body, signal }) => {
    signal.throwIfAborted();
    const { status, data } = await request('app/router', { body }, signal);
    signal.throwIfAborted();
    return { status, ok: status >= 200 && status < 300, json: async () => data };
  };
  async function title(threadId, prompt, alternate) {
    const target = profile;
    const current = () => connected && profile === target && routerEnabled;
    const readName = async () => (await request('rpc', { method: 'thread/read', params: { threadId, includeTurns: false } })).thread.name;
    const existing = await readName();
    if (existing || !current()) return existing;
    const name = await router().generateTitle(prompt, null, routerRequest, alternate);
    if (!current()) return null;
    if (!name) return { rejected: true };
    const latest = await readName();
    if (latest || !current()) return latest;
    await request('rpc', { method: 'thread/name/set', params: { threadId, name } });
    return name;
  }
  window.agent = {
    mobile: true,
    workflowActivity,
    workflowFinished(completed, queue) {
      // Keep SSH open until any follow-ups behind the workflow have been sent.
      if (connected && queue?.messages.length) draining.add(queue);
      request('app/workflowFinished', { completed }).catch(error => showError(error));
    },
    settings: async () => {
      void compactScheduleJournal().catch(() => {});
      const settings = await request('app/settings');
      configured = settings.configured;
      routerEnabled = settings.router === true;
      return profile;
    },
    providers: async () => profile.agents ?? [agent],
    get title() { return routerEnabled ? title : undefined; },
    get workflowReady() { return routerEnabled; },
    workflowVerdict: async (condition, reply, options, id) => {
      if (!routerEnabled) throw new Error('Add an OpenRouter key in Settings to run workflows.');
      const controller = new AbortController();
      workflowChecks.set(id, controller);
      try { return await router().workflowVerdict(condition, reply, null, options, routerRequest, undefined, controller.signal); }
      finally { workflowChecks.delete(id); }
    },
    cancelWorkflowCheck: id => workflowChecks.get(id)?.abort(),
    get useUsageReset() {
      if (!profile.usageReset) return undefined;
      return async ({ machine, provider, model, creditId }) => {
        const target = profile;
        if (!connected || !['codex', 'zcode'].includes(provider) || machine !== target.machine) return 'notSubmitted';
        if (!window.confirm('Use one ' + (provider === 'zcode' ? 'ZCode' : 'Codex') + ' reset on ' + target.host + '? This cannot be undone.')) return 'cancelled';
        if (!connected || profile !== target) return 'notSubmitted';
        return request('usageReset', { machine, provider, model, creditId, confirmed: true });
      };
    },
    exportShortcuts: shortcuts => request('app/export', { text: shortcutFiles(validResponseRules).shortcutFile(shortcuts) }),
    importShortcuts: async existing => {
      const text = await request('app/import');
      return text === null ? null : shortcutFiles(validResponseRules).parseShortcutFile(text, existing);
    },
    pickImage: () => request('app/image'),
    logo: name => request('app/logo', name ? { name } : {}),
    validateResend: (params, editToken) => {
      // Reserve space for any request ID allocated while the history reloads.
      serialize(Number.MAX_SAFE_INTEGER, 'rpc', { method: 'turn/start', params, editToken });
    },
    connect,
    rpc: (method, params, context) => {
      const call = { method, params, provider: context?.provider, editToken: context?.editToken }, key = earlyKey(call), waiting = early.get(key);
      const ask = () => request('rpc', { ...call, searchPreview: context?.searchPreview }, context?.signal);
      if (call.editToken) return ask();
      noteOpening(call);
      early.delete(key);
      return waiting ? waiting.answer.catch(ask) : ask();
    },
    respond: (id, result) => request('respond', { id, result }),
    onNotification: callback => { listeners.add(callback); return () => listeners.delete(callback); },
    dictation: { act: action => request('app/dictation', { action }), onChange: callback => { dictationChanged = callback; } },
    copyText: text => request('app/copy', { text }),
    openLink: href => request('app/openLink', { href }),
    linkMenu: href => request('app/copy', { text: href }),
    readImage: async () => { throw new Error('Open remote image attachments on the desktop.'); },
    preferences,
    savePreferences: async (patch, base) => {
      if (patch.messagePin || Object.hasOwn(patch, 'shortcuts') || patch.shortcutMove || profile.sharedMarkers && (patch.conversationNote || patch.finishedThread)) {
        const saved = await request('savePreferences', { patch: patch.shortcuts ? { shortcuts: patch.shortcuts } : patch, base });
        write('android-metadata:' + profile.machine, { ...cachedMetadata(), preferences: saved });
        return { ...localPreferences(), ...saved };
      }
      const saved = localPreferences(), before = localPreferences();
      if (patch.conversationNote || patch.finishedThread) localStorage.removeItem('android-seeded:' + profile.machine);
      if (patch.conversationNote) {
        const { machine, threadId, text } = patch.conversationNote;
        saved.conversationNotes ||= {};
        saved.conversationNotes[machine] = { ...saved.conversationNotes[machine], [threadId]: text };
      } else if (patch.finishedThread) {
        const { machine, threadId, finished } = patch.finishedThread;
        saved.finishedThreads ||= {};
        const ids = new Set(saved.finishedThreads[machine]);
        if (finished) ids.add(threadId); else ids.delete(threadId);
        saved.finishedThreads[machine] = [...ids];
      } else if (patch.startupProject) {
        const { machine, projectId } = patch.startupProject;
        saved.startupProjects = { ...saved.startupProjects, [machine]: projectId };
      } else Object.assign(saved, patch);
      write('android-preferences', saved);
      window.remoteCodexSettingsChanged?.(before, saved);
      return { ...saved, ...cachedMetadata().preferences };
    },
    saveConversationState: ({ machine, unread, completions }) => {
      const saved = localPreferences();
      saved.conversationStates = { ...saved.conversationStates, [machine]: { unread, completions } };
      write('android-preferences', saved);
    },
    pins: async () => (await refreshMetadata()).pins,
    setPin: async (threadId, pinned) => {
      const pins = await request('setPin', { threadId, pinned });
      write('android-metadata:' + profile.machine, { ...cachedMetadata(), pins });
      return pins;
    },
    conversationSync: async () => ({ enabled: false, historyEnabled: false, conflicts: [], catalog: 'android:' + profile.machine }),
    draft: target => {
      if (target.kind === 'composer') write('android-last-draft:' + target.machine, target);
      return draft(target);
    },
    saveDraft,
    draftRevision: target => draft(target)?.revision ?? null,
    saveDraftIfEmpty: (target, patch) => draft(target) ? null : saveDraft(target, patch),
    autosaveDraft: async (target, patch) => saveDraft(target, patch),
    clearDraft,
    composerDraft: target => {
      write('android-last-draft:' + target.machine, target);
      const record = draftRecord(target);
      return { draft: record.draft, turns: (record.pending || []).map(({ turnId, saved }) => ({ turnId, previousTurnId: saved.recovery?.previousTurnId })) };
    },
    consumeDraft: (target, revision, turnId, recovery) => {
      const { draft: saved, pending = [] } = draftRecord(target);
      if (!saved) return !turnId;
      if (saved.revision !== revision) return false;
      if (turnId) storeDraft(target, { target, pending: [...pending, { turnId, saved: { ...saved, recovery } }] });
      else clearDraft(target);
      return true;
    },
    settleDraft: (target, turnId, action) => {
      const record = draftRecord(target);
      const entry = record.pending?.find(item => item.turnId === turnId);
      if (!entry) return;
      if (action === 'queue' || action === 'restore' && (record.draft?.text || record.draft?.images?.length)) return entry.saved;
      if (action === 'restore') record.draft = entry.saved;
      record.pending = record.pending.filter(item => item !== entry);
      storeDraft(target, record);
    },
    moveDraft: (source, target, revision) => {
      if (draftKey(source) === draftKey(target)) return null;
      const previous = draft(source);
      if (!previous || revision !== undefined && (previous.revision !== revision || draft(target))) return null;
      const moved = saveDraft(target, previous);
      clearDraft(source);
      return moved;
    },
    lastDraft: machine => {
      const target = read('android-last-draft:' + machine, null);
      return target ? { target, draft: draft(target) || { text: '', images: [] } } : null;
    },
    draftIndicators: async (machine, ids) => ids.filter(threadId => {
      const saved = draft({ machine, kind: 'composer', threadId });
      return saved?.text?.trim() || saved?.images?.length;
    }),
    queues: async () => {
      const queues = Object.values(read('android-queues', {}));
      for (const queue of queues) for (const message of queue.messages) {
        if (!message.images?.length) continue;
        const parts = message.input.filter(part => part.type === 'image');
        message.images.forEach((image, i) => { image.url ??= parts[i]?.url; });
      }
      return queues;
    },
    saveQueue: async queue => {
      const before = read('android-queues', {});
      const next = { ...before };
      if (queue.messages.length) next[queue.key] = { ...queue, messages: queue.messages.map(compactImages) }; else delete next[queue.key];
      write('android-queues', next);
      const removed = before[queue.key]?.messages.filter(message => !queue.messages.some(saved => saved.draftId === message.draftId));
      if (removed?.length) {
        const entries = read(scheduleJournal, []);
        const retained = entries.filter(entry => !entry.draftId || !removed.some(message => message.draftId === entry.draftId));
        if (retained.length !== entries.length) write(scheduleJournal, retained);
      }
    },
    scheduledTasks: async () => {
      const target = profile, read = ++scheduleRead;
      const cached = scheduleSnapshot?.target === target ? scheduleSnapshot : null;
      if (!connected) return [];
      for (let attempt = 0; attempt < 2; attempt++) {
        const tasks = [];
        let after = '', revision;
        while (connected && target === profile && read === scheduleRead) {
          const page = await request('schedules', { after, revision: cached?.revision });
          if (!connected || target !== profile || read !== scheduleRead) return null;
          if (Array.isArray(page)) return page;
          if (page.unchanged) return cached.tasks;
          if (after && revision !== page.revision) break;
          revision = page.revision;
          tasks.push(...page.tasks);
          if (page.next === null) {
            scheduleSnapshot = { target, revision, tasks };
            return tasks;
          }
          after = page.next;
        }
      }
      return null;
    },
    scheduleMessage: async (message, hours) => {
      const target = profile;
      const draftId = typeof message.draftId === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(message.draftId) ? message.draftId : null;
      if (message.repeatHours && !target.recurringSchedules) throw new Error('Update the Android companion before scheduling repeats.');
      const fields = value => [value.input, value.turnSettings, ...(value.repeatHours ? [value.repeatHours] : [])];
      const identity = JSON.stringify([target.machine, message.thread.id, hours, ...fields(message)]);
      const key = await scheduleKey(identity);
      if (!connected || profile !== target) throw new Error('Reconnect before scheduling this message.');
      const inFlight = draftId ? `${draftId}:${key}` : key;
      if (scheduling.has(inFlight)) return scheduling.get(inFlight);
      const task = (async () => {
        const pending = read(scheduleJournal, []);
        const legacy = pending.find(entry => !entry.draftId && (entry.key === key || entry.key === identity));
        let known = draftId ? pending.find(entry => entry.draftId === draftId) : legacy;
        if (draftId && message.scheduleHours && !known && !legacy && !target.scheduleDraftMatching) {
          throw new Error('Update the Android companion to check the earlier schedule before retrying. Your draft was kept.');
        }
        if (!known && draftId && legacy) {
          const saved = await request('scheduleIdentity', { id: legacy.id, threadId: message.thread.id, draftId }).catch(error => {
            if (error.message === 'Unsupported mobile operation.') return null;
            throw error;
          });
          if (!connected || profile !== target) throw new Error('Reconnect before scheduling this message.');
          if (saved?.matches) known = legacy;
          if (saved?.matches == null && !window.confirm('An older matching schedule may already exist. Create a separate schedule for this draft?')) {
            throw new Error('Check Scheduled messages or conversation history for the earlier request. Your draft was kept.');
          }
        }
        const id = known?.id || draftId || crypto.randomUUID();
        const forget = () => {
          const entries = read(scheduleJournal, []);
          if (entries.some(entry => entry.id === id)) write(scheduleJournal, entries.filter(entry => entry.id !== id));
        };
        const wire = compactImages(message);
        const result = await request('scheduleCreate', { message: wire, hours, id }, undefined, () => {
          const entries = read(scheduleJournal, []);
          if (!known && !draftId) write(scheduleJournal, [...entries, { key, id }]);
          if (known && draftId && !known.draftId) {
            write(scheduleJournal, entries.map(entry => entry.id === id ? { ...entry, draftId } : entry));
          }
        }).catch(error => {
          if (!known && error.requestNotSent) forget();
          throw error;
        });
        if (draftId && result.status) {
          const payload = JSON.stringify(fields(message));
          const text = message.input.length === 1 && message.input[0]?.type === 'text' && message.input[0].text;
          const matches = result.message && JSON.stringify(fields(result.message)) === payload ||
            result.requestHash && result.requestHash === await scheduleKey(payload) ||
            !message.repeatHours && !result.message && !result.requestHash && typeof text === 'string' && result.prompt === text.trim();
          if (!matches) throw new Error('A schedule already exists for this draft. Check Scheduled messages or conversation history. Your current changes were kept.');
        }
        const queue = draftId && read('android-queues', {})[`${target.machine}:${message.thread.id}`];
        if (!known || !queue?.messages.some(entry => entry.draftId === draftId)) forget();
        return result;
      })().finally(() => scheduling.delete(inFlight));
      scheduling.set(inFlight, task);
      return task;
    },
    scheduledTask: (id, token) => request('scheduleGet', { id, token }),
    editScheduledTask: (id, patch, token) => request('scheduleEdit', { id, patch, token }),
    cancelScheduledTask: id => request('scheduleCancel', { id }),
    sendScheduledTaskNow: (id, expectedRun) => request('scheduleRunNow', { id, expectedRun }),
    dismissScheduledTask: id => {
      if (!window.confirm('Have you checked the history for this delivery?')) return;
      return request('scheduleDismiss', { id });
    },
    editLock: (threadId, token) => request('editLock', { threadId, token })
  };

  window.pauseRemoteAndroid = () => {
    active = false;
    clearTimeout(retryTimer);
    failures = 0;
    if (connected || connectTask) disconnected('Paused. Reconnect to check for new messages.', true);
  };
  window.resumeRemoteAndroid = () => {
    active = true;
    if (connected && typeof updateWorkflowActivity === 'function') updateWorkflowActivity();
    if (!configured || !attempted || connected || typeof state === 'undefined') return;
    clearTimeout(retryTimer);
    if (state.connecting || connectTask) {
      if (disconnectReason !== null || !connectTask) retryTimer = setTimeout(() => window.resumeRemoteAndroid(), 100);
    } else void window.connectAndroid();
  };
  window.connectAndroid = () => {
    if (!configured) return request('app/pair');
    if (typeof state !== 'undefined' && state.options) return connectRenderer();
  };
  async function connectRenderer() {
    // The renderer owns conversation selection and restoration.
    return window.remoteCodexConnect();
  }

  addEventListener('DOMContentLoaded', () => {
    document.body.dataset.mobile = '';
    const header = document.querySelector('main > header');
    const sidebar = document.querySelector('.sidebar');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'mobile-drawer-toggle subtle';
    button.setAttribute('aria-label', 'Conversations');
    button.setAttribute('aria-expanded', 'false');
    button.textContent = '☰';
    header.prepend(button);
    const heading = header.querySelector('h1');
    const title = document.createElement('button');
    title.type = 'button';
    title.className = 'show-full-title';
    title.setAttribute('aria-label', 'Show full conversation title');
    heading.after(title);
    const fullTitle = document.createElement('div');
    fullTitle.id = 'full-title';
    fullTitle.popover = 'auto';
    title.popoverTargetElement = fullTitle;
    fullTitle.addEventListener('beforetoggle', () => { fullTitle.textContent = heading.textContent; });
    document.body.append(fullTitle);

    const models = document.createElement('div');
    models.className = 'mobile-models';
    document.querySelector('.composer-bottom .controls').prepend(models);
    models.append(...['attach-images', 'model', 'effort', 'speed'].map(id => document.getElementById(id)));
    const drawer = open => {
      document.body.classList.toggle('drawer-open', open);
      button.setAttribute('aria-expanded', String(open));
      sidebar.inert = !open && !window.remoteCodexWide?.matches;
    };
    drawer(false);
    window.remoteCodexWide?.addEventListener('change', () => drawer(false));
    button.onclick = () => drawer(!document.body.classList.contains('drawer-open'));
    sidebar.addEventListener('click', event => {
      if (event.target.closest('.thread,#new-chat,.project-new')) drawer(false);
    });
    for (const id of ['clone-conversation', 'archive-conversation']) {
      document.getElementById(id).addEventListener('click', () => drawer(false));
    }
    const settings = document.createElement('dialog');
    settings.className = 'mobile-settings';
    settings.setAttribute('aria-label', 'Settings');
    const option = (label, action) => {
      const button = document.createElement('button');
      button.className = 'subtle';
      button.textContent = label;
      button.onclick = async () => { settings.close(); try { await action(); } catch (error) { showError(error); } };
      settings.append(button);
      return button;
    };
    option(window.remoteCodexIOS ? 'Macs and servers' : 'Saved servers', () => request('app/pair'));
    const key = option('OpenRouter', async () => {
      routerEnabled = await request('app/routerKey');
      if (routerEnabled && connected) renderThreads();
    });
    option('Review & fix workflow', () => {
      const existing = promptShortcuts().find(entry => entry.workflow && entry.label === 'Review & fix');
      if (existing) return editShortcut(existing.id);
      editShortcut();
      selectShortcutTab($('workflow-tab'));
      $('shortcut-label').value = 'Review & fix';
      $('workflow-prompt').value = 'Review the current changes for bugs, warnings and actionable suggestions. Report findings only. Do not edit files.';
      $('workflow-condition').value = 'The review found no unresolved bugs, warnings or actionable suggestions.';
      renderWorkflowSteps(['Fix the review findings and actionable suggestions. Keep the changes minimal and run the relevant tests.']);
    });
    option('Import or export shortcuts', () => shareShortcuts());
    settings.append(document.querySelector('label[for="theme-select"]'), document.getElementById('theme-select'),
      document.querySelector('label[for="logo-select"]'), document.getElementById('logo-select'),
      document.querySelector('.sound-setting'), document.querySelector('.sound-volume'));
    option(window.remoteCodexIOS ? 'iPhone notifications' : 'Android notifications', () => request('app/notifications'));
    const hint = document.createElement('p');
    hint.className = 'muted';
    settings.append(hint);
    option('Close', () => {});
    document.body.append(settings);
    document.querySelector('#open-settings').onclick = () => {
      key.textContent = routerEnabled ? 'OpenRouter · Key saved' : 'Add OpenRouter key';
      const archive = document.body.classList.contains('mobile-archive');
      const needsUpgrade = !archive && profile.agents?.some(entry => entry.id === 'codex' && entry.enabled);
      hint.hidden = !connected || !needsUpgrade && profile.recurringSchedules;
      hint.textContent = needsUpgrade ? 'Reconnect the updated desktop to upgrade the companion for archive, restore and cloning.'
        : 'Enable dispatchSchedules on the companion to schedule and repeat messages.';
      void showLogo();
      settings.showModal();
    };
    document.querySelector('#connect').onclick = () => window.connectAndroid();
    addEventListener('keydown', event => { if (event.key === 'Escape') drawer(false); });
    document.querySelector('main').addEventListener('click', event => {
      if (!document.body.classList.contains('drawer-open') || button.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      drawer(false);
    }, true);

    let press, consumed = false;
    const cancelPress = () => { clearTimeout(press); press = null; };
    let x, y;
    document.addEventListener('pointerdown', event => {
      cancelPress(); consumed = false;
      const target = event.target.closest('.thread,#shortcut-buttons button');
      if (event.pointerType !== 'touch' || !target) return;
      x = event.clientX; y = event.clientY;
      press = setTimeout(() => {
        consumed = true;
        target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      }, 500);
    });
    document.addEventListener('pointermove', event => { if (Math.abs(event.clientX - x) > 8 || Math.abs(event.clientY - y) > 8) cancelPress(); });
    document.addEventListener('pointerup', cancelPress);
    document.addEventListener('pointercancel', cancelPress);
    document.addEventListener('click', event => {
      if (consumed) { event.preventDefault(); event.stopImmediatePropagation(); consumed = false; }
    }, true);
    setInterval(() => {
      if (!connected || document.hidden) return;
      emit({ method: 'conversations/synced', params: {} });
      emit({ method: 'scheduler/updated', params: {} });
    }, 15000);
  });
})();
