const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { AgentPool, poolOptions } = require('../agent-pool.cjs');
const { connectionKey } = require('../providers.cjs');
const { DraftStore, registerDraftIpc } = require('../drafts.cjs');

const directory = fs.mkdtempSync(path.join(app.getPath('temp'), 'remote-machines-'));
app.setPath('userData', path.join(directory, 'profile'));
const remote = randomUUID();
let profiles = [{ id: 'primary', name: 'Local', autoConnect: true }, { id: remote, name: 'Remote', autoConnect: true }];
const localThreads = [];
const connections = [], searches = [], markerChanges = [], approvals = [], usageReads = [];
for (const { id, name } of profiles) {
  const prefix = id === 'primary' ? '' : id + ':';
  const options = poolOptions(id === 'primary' ? { mode: 'local' } : { mode: 'ssh', host: 'user@test' });
  const providers = new AgentPool().listProviders(options);
  const settings = () => ({ ...options, machineProfiles: profiles, machine: connectionKey(options), agents: providers });
  const project = { id: 'same', name: 'Rapidcode', roots: [{ path: '/' + name }] };
  const thread = { id: 'same-chat', projectId: 'same', name: name + ' conversation', cwd: '/' + name, status: { type: 'idle' }, historyMode: 'paginated' };
  const handle = (key, fn) => ipcMain.handle(prefix + key, fn);
  const drafts = new DraftStore(path.join(directory, id));
  const threads = id === remote ? [] : localThreads;
  threads.push(thread);
  if (id === remote) {
    threads.push({ ...thread, id: 'other', name: 'Another conversation' });
    drafts.save({ machine: connectionKey(options), kind: 'composer', threadId: thread.id, cwd: thread.cwd }, { text: 'Saved' });
  }
  registerDraftIpc({ on: (key, fn) => ipcMain.on(prefix + key, fn), handle }, drafts, () => {});
  handle('settings', settings);
  handle('logo', () => 'classic');
  handle('schedule-sharing', () => ({ enabled: false }));
  handle('providers', () => providers);
  handle('connect', () => { connections.push(id); return { options: settings(), connected: true }; });
  handle('preferences', () => ({ conversationStates: { [connectionKey(options)]: {
    unread: [thread.id], completions: { [thread.id]: 'completed' }
  } } }));
  for (const key of ['queues', 'pins', 'scheduled-tasks']) handle(key, () => []);
  ipcMain.on(prefix + 'save-conversation-state', (event, value, change) => { if (id === remote) markerChanges.push(change); event.returnValue = { ok: true }; });
  ipcMain.on(prefix + 'answer-shortcut', (_, request, accepted) => approvals.push({ id, request, accepted }));
  handle('rpc', (_, method, params) => {
    if (method === 'account/rateLimits/read') { usageReads.push(id); return {}; }
    if (method === 'model/list') return { data: [{ model: 'test' }] };
    if (method === 'project/list') return { data: [project] };
    if (method === 'thread/list') {
      if (params.searchTerm) searches.push(id);
      return { data: params.projectId === project.id || params.searchTerm ? threads : [], nextCursor: null };
    }
    if (method === 'thread/read' || method === 'thread/resume') return { thread: threads.find(item => item.id === params.threadId) };
    if (method === 'thread/turns/list') return { data: [{ id: 'turn', status: 'completed', items: [{ id: 'message', type: 'agentMessage', text: name + ' reply' }] }] };
    return { data: [], nextCursor: null };
  });
}
const broken = randomUUID();
profiles.push({ id: broken, name: 'Broken', error: 'Invalid saved scheduled tasks.' });
ipcMain.handle('update-machine', async (_, change) => {
  if (change.action === 'add') {
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(change.options.host, 'user@test');
    assert.equal(change.autoConnect, false);
    profiles.push({ id: remote, name: change.name, autoConnect: false });
    return profiles;
  }
  assert.equal(change.action, 'remove');
  return profiles = profiles.filter(profile => profile.id !== change.id);
});
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, preload: path.resolve(__dirname, '..', 'preload.cjs') } });
  win.webContents.on('console-message', event => { if (event.level === 'error') console.error(event.message); });
  const evaluate = script => win.webContents.executeJavaScript(script);
  const wait = async check => {
    for (let i = 0; i < 160; i++) {
      if (await (typeof check === 'function' ? check() : evaluate(check))) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw new Error('Timeout ' + check + ' ' + await evaluate("[document.querySelector('.sidebar').innerText, document.querySelector('#error').textContent, document.querySelector('iframe')?.contentDocument?.querySelector('#error')?.textContent]"));
  };
  await win.loadFile(path.resolve(__dirname, '..', 'index.html'));
  const child = "document.querySelector('iframe').contentDocument";
  await wait("document.querySelectorAll('.machine-group .thread').length === 3");
  await wait(child + ".querySelector('#messages').textContent.includes('Remote reply')");
  assert.deepEqual(markerChanges, [], 'Restoring a background draft cleared its markers');
  await evaluate("document.querySelector('.machine-group .thread').click()");
  await wait("$('messages').textContent.includes('Local reply')");
  assert.equal(await evaluate("$('chat-back').disabled && $('chat-forward').disabled"), true, 'Background startup added an invisible visit');
  const click = async selector => {
    const point = await evaluate(`(() => { const rect = (${selector}).getBoundingClientRect(); return { x: Math.round(rect.left + 20), y: Math.round(rect.top + 8) }; })()`);
    for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
  };
  await evaluate(`let moved = false;
    new MutationObserver(() => { moved = true; }).observe($('conversation-list'), { childList: true });
    const remoteRows = document.querySelectorAll('.machine-group:not(.current-machine) .thread');
    remoteRows[0].focus(); remoteRows[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))`);
  await wait("!document.querySelector('iframe').inert && document.querySelector('.current-machine .thread.selected')?.dataset.threadId === remoteRows[1].dataset.threadId");
  await click("document.querySelector('.machine-group .thread')");
  await wait("document.querySelector('iframe').inert");
  await click("document.querySelector('.machine-group:not(.current-machine) .thread[data-thread-id=same-chat]')");
  await wait("!document.querySelector('iframe').inert");
  await evaluate(child + ".querySelector('#chat-back').click()");
  await wait("document.querySelector('iframe').inert && !$('chat-forward').disabled");
  await evaluate("$('chat-forward').click()");
  await wait("!document.querySelector('iframe').inert && " + child + ".querySelector('#thread-title').textContent === 'Remote conversation'");
  await evaluate(`const remoteDoc = ${child};
    const cycle = (doc, key, type = 'keydown', shiftKey = false) => doc.dispatchEvent(new KeyboardEvent(type, { key, ctrlKey: true, shiftKey, bubbles: true }));
    cycle(remoteDoc, 'Tab')`);
  assert.equal(await evaluate("remoteDoc.querySelector('#recent-chats [aria-selected=true] span').textContent"), 'Local conversation');
  await evaluate("cycle(remoteDoc, 'Escape'); cycle(remoteDoc, 'Control', 'keyup')");
  assert.equal(await evaluate("document.querySelector('iframe').inert"), false);
  await evaluate("cycle(remoteDoc, 'Tab'); cycle(remoteDoc, 'Control', 'keyup')");
  await wait("document.querySelector('iframe').inert");
  await evaluate("cycle(document, 'Tab'); cycle(document, 'Control', 'keyup')");
  await wait("!document.querySelector('iframe').inert");
  await evaluate("remoteDoc.querySelector('#chat-back').click()");
  await wait("document.querySelector('iframe').inert");
  await evaluate("document.querySelector('.machine-group:not(.current-machine) .thread[data-thread-id=other]').click()");
  await wait("remoteDoc.querySelector('#thread-title').textContent === 'Another conversation' && remoteDoc.querySelector('#chat-forward').disabled");
  await evaluate("document.querySelector('.current-machine .thread[data-thread-id=same-chat]').click()");
  await wait("remoteDoc.querySelector('#thread-title').textContent === 'Remote conversation'");
  await evaluate("remoteDoc.dispatchEvent(new KeyboardEvent('keydown', { key: '[', metaKey: true }))");
  await wait("remoteDoc.querySelector('#thread-title').textContent === 'Another conversation'");
  await evaluate("remoteDoc.dispatchEvent(new KeyboardEvent('keydown', { key: ']', metaKey: true }))");
  await wait("remoteDoc.querySelector('#thread-title').textContent === 'Remote conversation' && remoteDoc.querySelector('#prompt').value === 'Saved'");
  await evaluate("cycle(remoteDoc, 'Tab', 'keydown', true); cycle(remoteDoc, 'Control', 'keyup')");
  await wait("document.querySelector('iframe').inert");
  await evaluate("$('chat-back').click()");
  await wait("!document.querySelector('iframe').inert && remoteDoc.querySelector('#thread-title').textContent === 'Remote conversation'");
  console.log('PASS conversation history, branching and recent chat switching across machines');
  assert.equal(await evaluate('moved'), false);
  await evaluate(`document.querySelector('.current-machine .thread.selected').dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 200 }))`);
  await wait("!" + child + ".querySelector('#thread-menu').hidden && document.elementFromPoint(45, 205).tagName === 'IFRAME'");
  await evaluate(child + ".dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
  await wait("document.elementFromPoint(45, 205).tagName !== 'IFRAME'");
  const sound = `window.plays = 0; preferences.completionSound = true; $('completion-volume').value = '50';
    completionSound.audio = { pause() {}, play() { window.plays++; return Promise.resolve(); } }; playCompletionSound()`;
  await evaluate('machineView.soundClock.lastAt = -Infinity; ' + sound);
  await win.webContents.mainFrame.frames[0].executeJavaScript(sound);
  assert.equal(await evaluate("window.plays + document.querySelector('iframe').contentWindow.plays"), 1);
  await evaluate(`const input = ${child}.querySelector('#search'); input.value = 'conversation'; input.dispatchEvent(new Event('input'))`);
  await wait(() => new Set(searches).size === 2);
  await wait("document.querySelectorAll('.thread').length === 3");
  await click("document.querySelector('.machine-group .thread')");
  await wait("document.querySelector('iframe').inert && $('messages').textContent.includes('Local reply')");
  const report = (method, status) => win.webContents.send(remote + ':notification', {
    method, params: { threadId: 'same-chat', turn: { id: 'server-turn', status } }
  });
  report('turn/started', 'inProgress');
  await wait("document.querySelector('.machine-group:not(.current-machine) .thread .working')");
  assert.equal(await evaluate("state.active.has('same-chat')"), false);
  report('turn/completed', 'completed');
  await wait("!document.querySelector('.machine-group .thread .working')");
  const propose = (request, after) => win.webContents.send(remote + ':shortcut-proposal', { id: request, source: 'Test', after });
  const proposal = { label: 'Review', prompt: 'Check changes' };
  const badge = "document.querySelector('.machine-group:not(.current-machine) .shortcut-pending')";
  propose('expired', proposal);
  await wait('!' + badge + '.hidden');
  assert.equal(await evaluate(child + ".querySelector('#shortcut-approval').open"), false);
  propose('expired');
  await wait(badge + '.hidden');
  propose('live', proposal);
  await wait('!' + badge + '.hidden');
  const remoteFrame = win.webContents.mainFrame.frames[0];
  await remoteFrame.executeJavaScript("usage.lastReadAt = Date.now();");
  const reads = () => usageReads.filter(id => id === remote).length;
  const before = reads();
  await remoteFrame.executeJavaScript('pollUsage()');
  assert.equal(reads(), before);
  await remoteFrame.executeJavaScript('usage.lastReadAt -= 5 * 60000; pollUsage()');
  assert.equal(reads(), before + 1);
  await click(badge);
  await wait(child + ".querySelector('#shortcut-approval').open");
  await wait(() => reads() === before + 2);
  await evaluate(child + ".querySelector('#approve-shortcut').click()");
  await wait(() => approvals.length === 1);
  assert.deepEqual(approvals, [{ id: remote, request: 'live', accepted: true }]);
  await click("document.querySelector('.machine-group .thread')");
  await wait("document.querySelector('iframe').inert");
  await evaluate(`$('open-settings').click(); const picker = document.querySelector('#machine-picker');
    window.confirm = text => text.includes('Invalid saved scheduled tasks.');
    picker.value = '${broken}'; picker.onchange()`);
  await wait("picker.options.length === 2 && document.querySelectorAll('iframe').length === 1");
  await evaluate(`picker.value = '${remote}'; picker.onchange()`);
  await wait(child + ".querySelector('#settings-dialog').open");
  assert.equal(await evaluate("document.elementFromPoint(45, 205).tagName"), 'IFRAME');
  const target = await remoteFrame.executeJavaScript("drafts.target");
  const store = new DraftStore(path.join(directory, remote));
  const blocked = path.join(store.folder(target), 'draft.json.tmp');
  fs.mkdirSync(blocked, { recursive: true });
  await remoteFrame.executeJavaScript("$('prompt').value = 'Keep my draft'; $('prompt').dispatchEvent(new Event('input'))");
  await evaluate(`document.querySelector('iframe').contentWindow.confirm = () => true;
    const buttons = ${child}.querySelector('#machine-settings').elements; buttons.edit.click(); buttons.removeMachine.click()`);
  await wait(child + ".querySelector('#machine-settings [role=alert]').textContent.includes('drafts')");
  assert.equal(await evaluate(child + ".querySelector('#prompt').value"), 'Keep my draft');
  fs.rmdirSync(blocked);
  const edit = { ...target, kind: 'edit-message', itemId: 'earlier' };
  const editBlock = path.join(store.folder(edit), 'draft.json.tmp');
  fs.mkdirSync(editBlock, { recursive: true });
  assert.equal(await remoteFrame.executeJavaScript(`Boolean(saveEditorDraft(${JSON.stringify(edit)}, 'Keep my edit'))`), false);
  await evaluate('buttons.removeMachine.click()');
  await wait(child + ".querySelector('#machine-settings [role=alert]').textContent.includes('drafts')");
  fs.rmdirSync(editBlock);
  await evaluate('buttons.removeMachine.click()');
  await wait("!document.querySelector('iframe') && !document.querySelector('.machine-group') && $('threads').isConnected");
  assert.equal(await evaluate("$('chat-back').disabled && $('chat-forward').disabled"), true, 'Removing a machine left duplicate visits');
  assert.equal(store.read(target).text, 'Keep my draft');
  assert.equal(store.read(edit).text, 'Keep my edit');
  const [local] = localThreads;
  const extraThreads = [{ ...local, id: 'middle', name: 'Middle' }, { ...local, id: 'last', name: 'Last' },
    { ...local, id: 'agent:claude:next', provider: 'claude', name: 'Last' }];
  localThreads.push(...extraThreads);
  await evaluate(`const [middle, last, linked] = ${JSON.stringify(extraThreads)};
    state.threads.push(middle, last, linked);
    (async () => { await openThread(middle); await openThread(last); $('chat-back').click(); })()`);
  await wait("state.thread.id === 'middle' && !state.loading");
  await evaluate("archiveConversation(middle)");
  assert.equal(await evaluate("!$('chat-forward').disabled"), true, 'Archive lost forward history');
  await evaluate("$('chat-back').click()");
  await wait("state.thread?.id === 'same-chat' && !state.loading");
  await evaluate("$('chat-forward').click()");
  await wait("state.thread?.id === 'last' && !state.loading");
  await evaluate(`saveHandoff(sessionLinks(), { name: last.name, parts: [
    { id: last.id, provider: 'codex', through: 'turn' }, { id: linked.id, provider: 'claude', token: 'test' }
  ] }); openThread(linked)`);
  await evaluate("cycle(document, 'Tab')");
  assert.equal(await evaluate("$('recent-chats').childElementCount"), 2, 'Handoff duplicated the conversation');
  await evaluate("cycle(document, 'Escape'); $('chat-back').click()");
  await wait("state.thread?.id === 'same-chat' && !state.loading");
  await evaluate("$('chat-forward').click()");
  await wait("state.thread?.id === 'agent:claude:next' && !state.loading");
  console.log('PASS history keeps its position after archive and follows the latest linked agent');
  await evaluate(`$('open-settings').click();
    const form = document.getElementById('machine-settings');
    form.elements.add.click(); form.elements.host.value = 'user@test'; form.elements.displayName.value = 'Studio';
    form.elements.autoConnect.checked = false; form.elements.save.click()`);
  await wait("document.querySelector('iframe')?.contentDocument?.querySelector('#server-status')?.textContent === 'Not connected'");
  assert.deepEqual(connections.sort(), ['primary', remote].sort());
  await evaluate(child + ".querySelector('#connect').click()");
  await wait(() => connections.length === 3);
  assert.equal(connections.at(-1), remote);
  win.destroy();
  console.log('PASS simultaneous connections, duplicate project and conversation IDs, search and switching');
}).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
app.on('quit', () => fs.rmSync(directory, { recursive: true, force: true }));
