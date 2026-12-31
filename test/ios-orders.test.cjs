const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../ios/web/orders.js'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

function page({ steers = true, connected = true } = {}) {
  const reports = [], calls = [];
  const error = { hidden: true }, errorText = { textContent: '' };
  const state = {
    connected, loading: false, thread: { id: 'agent:claude:1' }, active: new Map(), owned: new Set(['agent:claude:1']),
    items: new Map(), requests: new Map(), requestCards: new Map()
  };
  let tick, time = 1000, nextSend = () => ({ failed: false });
  const window = { remoteCodexAssistant: value => reports.push(JSON.parse(JSON.stringify(value))) };
  vm.runInNewContext(source, {
    window, state, agentName: () => 'Claude', supports: () => steers, openingConversation: () => false, accessKey: () => 'm1',
    messageInput: text => [{ type: 'text', text }], Date: { now: () => time },
    rpc: async (method, params) => { calls.push([method, { ...params }]); return {}; },
    send: async (event, steer, action) => { calls.push(['send', action.shortcut]); return nextSend(); },
    submitMessage: async (message, steer) => { calls.push(['steer', message.text, steer]); },
    setInterval: callback => { tick = callback; return 1; }, clearInterval: () => { tick = null; },
    setTimeout: callback => setImmediate(callback),
    document: { getElementById: id => id === 'error' ? error : errorText }
  });
  const order = message => window.remoteCodexOrder(message);
  let number = 0;
  return {
    state, reports, calls, order, tick: () => { tick?.(); return reports.at(-1); }, isWatching: () => Boolean(tick),
    wait: ms => { time += ms; },
    begin: id => state.active.set('agent:claude:1', id), end: () => state.active.clear(),
    add: (turnId, item) => { const id = 'item-' + ++number; state.items.set(id, { item: { id, ...item }, turnId }); },
    fail: text => { error.hidden = false; errorText.textContent = text; }, sends: callback => { nextSend = callback; },
    request: (id, params, labels = ['Allow once', 'Decline']) => {
      state.requests.set(id, { params: { threadId: 'agent:claude:1', ...params } });
      const buttons = labels.map(textContent => ({ textContent, click: () => calls.push([textContent, id]) }));
      state.requestCards.set(id, { querySelectorAll: () => buttons });
    }
  };
}
const mac = (tool, args, text) => ({ type: 'mcpToolCall', server: 'Mac', tool, arguments: args, ...(text && { result: { content: [{ type: 'text', text }] } }) });

test('tells the app each step in plain words, and only what changed', async () => {
  const chat = page();
  chat.order({ type: 'watch', on: true });
  assert.deepEqual(chat.reports, [{ name: 'Claude', working: false, question: null, problem: '', onScreen: false, text: '' }]);
  chat.order({ type: 'ask', text: 'Write to Dana' });
  assert.deepEqual([chat.reports.at(-1).working, chat.reports.at(-1).onScreen, chat.reports.at(-1).text], [true, true, '']);
  await settle();
  assert.deepEqual(chat.calls, [['send', 'Write to Dana']]);
  chat.begin('turn-1');
  chat.add('turn-1', mac('look', { app: 'Mail' }, 'Mail — Inbox\n@e1 button “New Message”\n@e12 button “Send”'));
  assert.equal(chat.tick().text, 'Looking at Mail');
  const count = chat.reports.length;
  chat.tick();
  assert.equal(chat.reports.length, count);
  chat.add('turn-1', mac('act', { steps: [{ action: 'click', element: '@e12' }] }));
  assert.equal(chat.tick().text, 'Clicking “Send”');
  chat.add('turn-1', mac('act', { steps: [{ action: 'click', element: 'e1' }, { action: 'type', text: 'Hello\n Dana' }, { action: 'keys', keys: 'tab' }] }));
  assert.equal(chat.tick().text, 'Clicking “New Message” · Typing “Hello Dana” · Pressing tab');
  chat.add('turn-1', mac('act', {}));
  assert.equal(chat.tick().text, 'Working on the screen');
  chat.add('turn-1', { type: 'agentMessage', text: 'The mail is ready.' });
  chat.end();
  assert.deepEqual([chat.tick().working, chat.tick().text, chat.tick().problem], [false, 'The mail is ready.', '']);
  chat.order({ type: 'watch', on: false });
  assert.equal(chat.isWatching(), false);
});

test('work in the chat alone is not on the screen', () => {
  const chat = page();
  chat.begin('turn-1');
  chat.add('turn-1', { type: 'commandExecution', command: 'npm test' });
  chat.order({ type: 'watch', on: true });
  assert.deepEqual([chat.reports[0].working, chat.reports[0].onScreen, chat.reports[0].text], [true, false, 'Running npm test']);
  chat.add('turn-1', mac('scroll', { direction: 'down' }));
  assert.equal(chat.tick().onScreen, true);
});

test('a correction reaches the AI while it works, and otherwise waits its turn', async () => {
  for (const steers of [true, false]) {
    const chat = page({ steers });
    chat.begin('turn-1');
    chat.order({ type: 'watch', on: true });
    chat.order({ type: 'ask', text: 'No, the other one' });
    await settle();
    assert.deepEqual(chat.calls, [steers ? ['steer', 'No, the other one', true] : ['send', 'No, the other one']]);
    assert.equal(chat.reports.at(-1).onScreen, true);
  }
});

test('stops the turn once, also one that has not started yet', async () => {
  const chat = page();
  chat.order({ type: 'watch', on: true });
  chat.order({ type: 'ask', text: 'Delete it' });
  chat.order({ type: 'stop' });
  await settle();
  assert.deepEqual(chat.calls, [['send', 'Delete it']]);
  chat.begin('turn-1');
  chat.tick(); chat.tick();
  chat.order({ type: 'stop' });
  assert.deepEqual(chat.calls.slice(1), [['turn/interrupt', { threadId: 'agent:claude:1', turnId: 'turn-1' }]]);
});

test('the next order waits until the stopped turn has ended', async () => {
  const chat = page();
  chat.begin('turn-1');
  chat.order({ type: 'watch', on: true });
  chat.order({ type: 'stop' });
  chat.order({ type: 'ask', text: 'Continue' });
  await settle(); await settle();
  assert.equal(chat.calls.length, 1);
  chat.end();
  for (let i = 0; i < 5; i++) await settle();
  assert.deepEqual(chat.calls.at(-1), ['send', 'Continue']);
});

test('answers a question with the buttons of the chat', () => {
  const chat = page();
  chat.begin('turn-1');
  chat.request(7, { reason: 'On the Mac’s screen', command: 'Click “Send” in Mail?' });
  chat.order({ type: 'watch', on: true });
  assert.deepEqual(chat.reports[0].question, { id: '7', text: 'Click “Send” in Mail?', short: true });
  chat.order({ type: 'answer', id: '8', allow: true });
  assert.deepEqual(chat.calls, []);
  chat.order({ type: 'answer', id: '7', allow: false });
  chat.order({ type: 'answer', id: '7', allow: true });
  assert.deepEqual(chat.calls, [['Decline', 7], ['Allow once', 7]]);
});

test('a question that cannot be read in full is only answered in the chat', () => {
  const long = page();
  long.request(1, { reason: 'Runs a command', command: 'x'.repeat(500) });
  long.order({ type: 'watch', on: true });
  assert.equal(long.reports[0].question.short, false);
  assert.ok(long.reports[0].question.text.length <= 400);
  long.order({ type: 'answer', id: '1', allow: true });
  const form = page();
  form.request(1, { message: 'Which account?' }, ['Send answer']);
  form.order({ type: 'watch', on: true });
  assert.deepEqual(form.reports[0].question, { id: '1', text: 'Which account?', short: false });
  form.order({ type: 'answer', id: '1', allow: true });
  assert.deepEqual(form.calls, []);
  const other = page();
  other.request(1, { threadId: 'agent:claude:2', command: 'ls' });
  other.order({ type: 'watch', on: true });
  assert.equal(other.reports[0].question, null);
});

test('says why an order did not arrive', async () => {
  const offline = page({ connected: false });
  offline.order({ type: 'watch', on: true });
  offline.order({ type: 'ask', text: 'Hello' });
  await settle();
  assert.deepEqual([offline.reports.at(-1).working, offline.reports.at(-1).problem], [false, 'The chat is not connected yet.']);
  assert.deepEqual(offline.calls, []);

  const failed = page();
  failed.sends(() => { failed.fail('The model is not available.'); return { failed: true }; });
  failed.order({ type: 'watch', on: true });
  failed.order({ type: 'ask', text: 'Hello' });
  await settle();
  assert.equal(failed.reports.at(-1).problem, 'The model is not available.');

  const silent = page();
  silent.order({ type: 'watch', on: true });
  silent.order({ type: 'ask', text: 'Hello' });
  await settle();
  silent.wait(21_000);
  assert.deepEqual([silent.tick().working, silent.tick().problem], [false, 'The chat did not start on this. Look at it there.']);
});
