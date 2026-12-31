const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../ios/web/work.js'), 'utf8');

function page({ first, profile = { machine: 'access:m1' }, connected = true } = {}) {
  const told = [], opened = [], errors = [], saved = new Map(profile ? [['android-profile', JSON.stringify(profile)]] : []), listeners = {};
  let ready, notified, every;
  const thread = (id, title) => ({ id, title, provider: 'claude' });
  const context = {
    state: { connected, connecting: false, loading: false, thread: thread('one', '  Fix\n the login '), threads: [thread('two', 'Second')], pinnedThreads: new Map(), active: new Map(), dispatching: new Set(), sendOperation: null },
    composerSends: new Map(), asking: new Set(),
    accessKey: () => 'access:m1', threadProvider: thread => thread.provider || 'codex', titleOf: thread => thread.title,
    agentName: provider => provider === 'claude' ? 'Claude Code' : 'Codex', interactionStatus: id => context.asking.has(id) ? 'Waiting for your approval' : null,
    openConversationLink: async id => { opened.push(id); if (id === 'missing') throw new Error('This chat is gone.'); context.state.thread = thread(id, id); }, showError: error => errors.push(error.message),
    localStorage: { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) },
    addEventListener: (type, callback) => { if (type === 'DOMContentLoaded') ready = callback; else listeners[type] = callback; },
    setInterval: callback => { every = callback; }, setTimeout, queueMicrotask, Date,
    window: { agent: { onNotification: callback => { notified = callback; } }, remoteCodexFirstChat: first, remoteCodexRunning: chats => told.push(JSON.parse(JSON.stringify(chats))) }
  };
  vm.runInNewContext(source, context);
  ready();
  return { ...context, context, told, opened, errors, saved, tick: () => every(), notify: async () => { notified(); await null; }, submit: async () => { listeners.submit(); await null; } };
}
const one = { id: 'one', turn: 't1', title: 'Fix the login', provider: 'claude', agent: 'Claude Code' };

test('tells the app what is running, once per change', async () => {
  const { state, told, asking, tick, notify } = page();
  tick();
  assert.deepEqual(told, [[]]);
  state.active.set('one', 't1');
  await notify(); tick();
  assert.deepEqual(told.slice(1), [[one]]);
  state.active.set('two', 't2'); tick();
  assert.deepEqual(told.at(-1).map(chat => [chat.id, chat.title]), [['one', 'Fix the login'], ['two', 'Second']]);
  asking.add('two'); tick();
  assert.deepEqual(told.at(-1), [one]);
  state.active.clear(); tick();
  assert.deepEqual(told.at(-1), []);
});

test('counts a message that is on its way, but not a scheduled one', async () => {
  const { state, composerSends, told, submit, tick } = page();
  state.sendOperation = {};
  await submit();
  assert.deepEqual(told.at(-1).map(chat => [chat.id, chat.turn]), [['new', null]]);
  state.sendOperation = null;
  composerSends.set('access:m1:one', {}); composerSends.set('access:other:two', {}); composerSends.set('access:m1:later', { scheduling: true });
  tick();
  assert.deepEqual(told.at(-1).map(chat => [chat.id, chat.turn]), [['one', null]]);
});

test('says nothing while disconnected, so the app keeps the last answer', () => {
  const { state, told, tick } = page();
  state.active.set('one', 't1'); tick();
  state.connected = false; state.active.clear(); tick();
  assert.deepEqual(told, [[one]]);
});

test('lets a message go out before the page sleeps', async () => {
  const { state, composerSends, window } = page();
  composerSends.set('access:m1:one', {});
  const settled = window.remoteCodexSettled();
  assert.equal(await Promise.race([settled, new Promise(resolve => setTimeout(resolve, 30, 'waiting'))]), 'waiting');
  state.active.set('one', 't1'); composerSends.clear();
  assert.deepEqual(JSON.parse(JSON.stringify(await settled)), [one]);
  state.connected = false;
  assert.equal(await window.remoteCodexSettled(), null);
});

test('starts with the chat of a notification', async () => {
  const { saved, opened } = page({ first: 'two' });
  assert.deepEqual(JSON.parse(saved.get('android-last-draft:access:m1')), { machine: 'access:m1', kind: 'composer', threadId: 'two', cwd: null, projectId: null });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(opened, ['two']);
  assert.equal(page({ first: 'two', profile: null }).saved.size, 0);
});

test('opens the chat of a notification as soon as the page is connected', async () => {
  const { state, opened, errors, window } = page({ connected: false });
  const open = window.remoteCodexOpen('two');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(opened, []);
  state.connected = true;
  await open;
  assert.deepEqual(opened, ['two']);
  await window.remoteCodexOpen('two');
  assert.deepEqual(opened, ['two']);
  await window.remoteCodexOpen('missing');
  assert.deepEqual(errors, ['This chat is gone.']);
});

test('shows the newest messages after coming back, until the person touches the chat', async () => {
  const scrolling = page => {
    const listeners = new Set(), timeline = { scrollHeight: 5000, clientHeight: 500, scrollTop: 1000, addEventListener: (type, callback) => listeners.add(callback), removeEventListener: (type, callback) => listeners.delete(callback) };
    let jumps = 0;
    page.context.document = { getElementById: () => timeline };
    page.context.scrollToBottom = force => { assert.equal(force, true); jumps++; timeline.scrollTop = timeline.scrollHeight - timeline.clientHeight; };
    return { timeline, listeners, touch: () => listeners.forEach(callback => callback()), jumps: () => jumps };
  };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms)), plain = value => JSON.parse(JSON.stringify(value));
  const loads = page({ connected: false }), a = scrolling(loads), shown = loads.window.remoteCodexReturned();
  assert.equal(a.timeline.scrollTop, 4500, 'the saved messages show their end at once');
  await wait(250); a.timeline.scrollHeight = 9000; loads.state.connected = true; loads.state.loading = true;
  await wait(250); loads.state.loading = false; a.timeline.scrollHeight = 12000;
  assert.deepEqual(plain(await shown), { gap: 0, touched: false });
  assert.equal(a.listeners.size, 0);

  const reads = page(), b = scrolling(reads), reading = reads.window.remoteCodexReturned();
  b.touch(); b.timeline.scrollTop = 2000;
  assert.deepEqual(plain(await reading), { gap: 2500, touched: true });
  assert.equal(b.jumps(), 1);

  const edits = page(), c = scrolling(edits); edits.state.messageEdit = {};
  await edits.window.remoteCodexReturned();
  assert.equal(c.jumps(), 0, 'a message that is being edited stays in view');

  const twice = page(), d = scrolling(twice), early = twice.window.remoteCodexReturned(), late = twice.window.remoteCodexReturned();
  assert.equal(await early, null);
  assert.equal((await late).gap, 0);
});
