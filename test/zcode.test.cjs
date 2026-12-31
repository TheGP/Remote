const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ZCodeConnection, modelId, threadId, zcodeMethods } = require('../zcode.cjs');
const { agentId } = require('../agent-pool.cjs');

async function until(predicate, message = 'Timed out waiting for fixture', timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const result = await predicate(); if (result) return result; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error(message);
}
async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-codex-zcode-test '));
  const children = [], requests = [], records = [], notifications = [], invocations = [];
  const connection = new ZCodeConnection((...args) => {
    invocations.push(args);
    const child = spawn(process.execPath, [path.join(__dirname, 'fixtures/zcode-server.cjs')], { cwd: args[2]?.cwd || directory, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (line, ...options) => {
      // Capture requests before their replies can arrive on a different stream.
      const request = JSON.parse(line);
      requests.push(request);
      records.push({ child, request });
      return write(line, ...options);
    };
    children.push(child); return child;
  });
  connection.on('notification', notification => notifications.push(notification));
  t.after(async () => {
    connection.disconnect();
    await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? undefined : new Promise(resolve => { child.once('exit', resolve); child.kill(); })));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await connection.connect({ mode: 'local', localCwd: directory, executablePath: process.execPath });
  return { connection, directory, children, requests, notifications, invocations, requestsFor: child => records.filter(record => record.child === child).map(record => record.request), send: message => children.at(-1).send(message) };
}
async function history(f) {
  const result = await f.connection.call('thread/list', { limit: 50 });
  const thread = result.data.find(entry => entry.name === 'Fixture conversation');
  assert.ok(thread, 'Native stored session did not appear in the thread list');
  await f.connection.call('thread/read', { threadId: thread.id, includeTurns: false });
  return thread;
}
const commands = f => f.requests.filter(request => request.method === 'v4/command');
test('mobile idle cleanup keeps active ZCode work, unanswered questions and native queues', async t => {
  const f = await fixture(t);
  await history(f);
  const runtime = await f.connection.runtime(f.directory);
  const { state } = runtime.topics.get('conversation/history-session');
  for (const list of [state.control.activeWorks, state.pendingInteractions, state.pendingCommands, state.backgroundWorks, state.queue.items]) {
    list.push({});
    f.connection.releaseIdleWorkspaces();
    assert.equal(runtime.closed, false);
    list.pop();
  }
  f.connection.releaseIdleWorkspaces();
  assert.equal(runtime.closed, true);
  assert.equal(f.connection.runtimes.size, 0);
  assert.ok((await f.connection.call('model/list', {})).data.length);
});

test('slow shortcut setup cannot stall ZCode history and retries on resume', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const runtime = await f.connection.runtime(f.directory);
  runtime.receive({ method: 'remote-codex/ready', params: { shortcuts: true } });
  const write = runtime.write.bind(runtime);
  const attempts = [];
  t.mock.method(runtime, 'write', message => {
    if (message.method !== 'session/resume') return write(message);
    attempts.push(message);
    if (attempts.length > 1) runtime.receive({ id: message.id, result: {} });
  });
  const thread = await history(f);
  assert.equal(attempts.length, 1);
  runtime.receive({ id: attempts[0].id, result: {} });
  assert.ok(!f.requests.some(request => request.id === attempts[0].id));
  await f.connection.call('thread/resume', { threadId: thread.id });
  await f.connection.call('thread/resume', { threadId: thread.id });
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].params.sessionId, 'history-session');
});

test('ZCode leaves automatic titles open for OpenRouter and preserves custom names', async t => {
  const f = await fixture(t), c = f.connection;
  const { thread } = await c.call('thread/start', { cwd: f.directory });
  assert.equal(thread.name, '');
  const sessionId = thread.id.split(':').at(-1);
  const read = async () => (await c.call('thread/read', { threadId: thread.id })).thread;
  const initial = '$scout Initial question';
  await c.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: initial }] });
  assert.match(commands(f).at(-1).params.payload.text, /scout skill\/SKILL\.md/);
  await c.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Follow-up' }] });
  f.send({ action: 'title', sessionId, meta: { title: 'Native title', titleSource: 'generated' } });
  const slot = (await c.runtime(f.directory)).topics.get('conversation/' + sessionId);
  await until(() => slot.state.meta.title === 'Native title');
  const loaded = await read();
  assert.equal(loaded.name, '');
  assert.equal(loaded.preview, initial);
  slot.state.rows.window = slot.state.rows.window.filter(row => row.rowId > 3);
  const ranges = () => f.requests.filter(request => request.method === 'v4/conversation/rowsRange').length;
  const before = ranges();
  assert.deepEqual(f.notifications.filter(event => event.params.firstPrompt).map(event => event.params.item.content[0].text), [initial]);
  const tail = await read();
  assert.equal(tail.preview, 'Native title');
  assert.equal(tail.needsTitlePrompt, true);
  assert.equal(ranges(), before);
  assert.equal((await c.call('thread/read', { threadId: thread.id, loadTitlePrompt: true })).titlePrompt, initial);
  assert.equal((await read()).preview, initial);
  assert.equal(ranges(), before + 1);
  assert.equal((await c.call('thread/list', {})).data.find(row => row.id === thread.id).name, '');
  const names = () => f.notifications.filter(event => event.method === 'thread/name/updated' && event.params.threadId === thread.id);
  assert.equal(names().length, 0);
  await c.call('thread/name/set', { threadId: thread.id, name: 'Native title' });
  await until(() => names().length);
  assert.equal((await read()).name, 'Native title');
  await c.call('thread/name/set', { threadId: thread.id, name: 'My rename' });
  await until(async () => (await read()).name === 'My rename');
});

test('ZCode caches an image-only opening without using a later prompt for the title', async t => {
  const f = await fixture(t), c = f.connection;
  const { thread: { id: threadId } } = await c.call('thread/start', { cwd: f.directory });
  await c.call('turn/start', { threadId, input: [{ type: 'image', url: 'data:image/png;base64,iVBORw0KGgo=' }] });
  await c.call('turn/start', { threadId, input: [{ type: 'text', text: 'Follow-up' }] });
  const slot = (await c.runtime(f.directory)).topics.get('conversation/' + threadId.split(':').at(-1));
  slot.state.rows.window = slot.state.rows.window.filter(row => row.rowId > 3);
  const read = () => c.call('thread/read', { threadId, loadTitlePrompt: true });
  const loaded = await read();
  assert.equal(loaded.titlePrompt, '');
  assert.ok(!loaded.thread.needsTitlePrompt);
  assert.equal((await read()).titlePrompt, '');
  assert.equal(f.requests.filter(request => request.method === 'v4/conversation/rowsRange').length, 1);
});

test('ZCode searches rendered emoji and shortcode titles in one catalog request', async t => {
  const f = await fixture(t), thread = await history(f);
  await f.connection.call('thread/name/set', { threadId: thread.id, name: ':red_circle: Regression :warning:' });
  for (const searchTerm of ['🔴 Regression ⚠️', ':red_circle: Regression :warning:']) {
    const before = f.requests.filter(request => request.method === 'session/list').length;
    const result = await f.connection.call('thread/list', { searchTerm });
    assert.deepEqual(result.data.map(row => row.id), [thread.id]);
    assert.equal(f.requests.filter(request => request.method === 'session/list').length, before + 1);
  }
});

test('ZCode shares concurrent catalog loads and keeps pagination stable across a fresh list', async t => {
  const f = await fixture(t), c = f.connection;
  for (let i = 0; i < 3; i++) await c.call('thread/start', { cwd: f.directory });
  const requests = () => f.requests.filter(request => request.method === 'session/list').length;
  const baseline = requests();
  const [first, other] = await Promise.all([c.call('thread/list', { limit: 1 }), c.call('thread/list', { limit: 2 })]);
  assert.equal(requests(), baseline + 1);
  assert.equal(first.data[0].id, other.data[0].id);
  const { thread: created } = await c.call('thread/start', { cwd: f.directory });
  const fresh = await c.call('thread/list', { limit: 50 });
  assert.equal(requests(), baseline + 2);
  assert.equal(fresh.data.length, 5);
  assert.ok(fresh.data.some(thread => thread.id === created.id));
  const rest = await c.call('thread/list', { cursor: other.nextCursor, limit: 50 });
  assert.equal(requests(), baseline + 2);
  assert.equal(rest.nextCursor, null);
  assert.equal(rest.data.length, 2);
  assert.equal(new Set([...other.data, ...rest.data].map(thread => thread.id)).size, 4);
  assert.ok(!rest.data.some(thread => thread.id === created.id));
  const archivedIds = fresh.data.map(thread => thread.id);
  const start = await c.call('thread/list', { archived: true, archivedIds, limit: 1 });
  const remaining = await c.call('thread/list', { archived: true, cursor: start.nextCursor, limit: 50 });
  assert.deepEqual([...start.data, ...remaining.data].map(thread => thread.id), archivedIds);
  const archived = await c.call('thread/list', { archived: true, archivedIds: [created.id] });
  assert.deepEqual(archived.data.map(thread => thread.id), [created.id]);
  await assert.rejects(c.call('thread/list', { archived: true, archivedIds: [created.id], cursor: first.nextCursor }), /list expired/);
  await assert.rejects(c.call('thread/list', { cursor: first.nextCursor, limit: 1, searchTerm: 'different' }), /list expired/);
});

test('ZCode history distinguishes a partial user row from a terminal turn header', () => {
  const c = new ZCodeConnection();
  const user = { kind: 'userInput', rowId: 2, turnId: 'thread-turn', text: 'Scheduled prompt', sourceCommandId: 'scheduled-command' };
  const header = { kind: 'turnHeader', rowId: 1, turnId: user.turnId, state: 'completedSuccess' };
  const [partial] = c.turns('thread', [user]);
  assert.equal(partial.sourceCommandId, user.sourceCommandId);
  assert.equal(partial.statusKnown, false);
  const [finished] = c.turns('thread', [header, user]);
  assert.equal(finished.sourceCommandId, user.sourceCommandId);
  assert.equal(finished.statusKnown, undefined);
  assert.equal(finished.status, 'completed');
  const [steered] = c.turns('thread', [{ ...header, sourceCommandId: 'primary-command' }, user]);
  assert.equal(steered.sourceCommandId, 'primary-command');
  assert.equal(steered.items[0].sourceCommandId, user.sourceCommandId);
});

test('ZCode reports cumulative conversation tokens from the native snapshot', async t => {
  const f = await fixture(t), thread = await history(f);
  const total = { totalTokens: 1200, inputTokens: 1000, outputTokens: 200, cachedInputTokens: 0 };
  assert.deepEqual(await f.connection.call('thread/tokenUsage/read', { threadId: thread.id }), { total });
  const notification = f.notifications.find(event => event.method === 'thread/tokenUsage/updated' && event.params.threadId === thread.id);
  assert.deepEqual(notification.params.tokenUsage.total, total);
});

test('ZCode preserves running status when a long turn header is outside the history page and promotes only the selected queue item', async t => {
  const f = await fixture(t), thread = await history(f);
  f.send({ action: 'long-turn' });
  await until(() => f.notifications.some(event => event.method === 'provider/queue/updated' && event.params.queue.items.length === 2));
  const page = await f.connection.call('thread/turns/list', { threadId: thread.id, limit: 1 });
  assert.equal(page.data[0].status, 'inProgress');
  assert.equal(page.data[0].items.length, 200);
  assert.equal((await f.connection.call('thread/read', { threadId: thread.id })).thread.status.type, 'active');
  await assert.rejects(f.connection.call('queue/sendNow', { threadId: thread.id, queueItemId: 'missing' }), /no longer available/);
  await f.connection.call('queue/sendNow', { threadId: thread.id, queueItemId: 'two' });
  assert.equal(commands(f).at(-1).params.type, 'sendQueuedNow');
  assert.deepEqual(commands(f).at(-1).params.payload, { queueItemId: 'two' });
  await until(() => f.notifications.some(event => event.method === 'provider/queue/updated' && event.params.queue.items.length === 1 && event.params.queue.items[0].queueItemId === 'one'));
  assert.equal(commands(f).filter(request => request.params.type === 'sendText').length, 0);
});

test('ZCode lists and invokes skills using the native session catalog', async t => {
  const f = await fixture(t);
  assert.ok(zcodeMethods.includes('skills/list'));
  const { data: [{ skills: [skill] }] } = await f.connection.call('skills/list', { cwds: [f.directory] });
  const thread = await history(f);
  const scoped = await f.connection.call('skills/list', { threadId: thread.id });
  assert.deepEqual(scoped.data[0].skills, [skill]);
  const [workspace, session] = f.requests.filter(request => request.method === 'skills/referenceCatalog').map(request => request.params);
  assert.equal(workspace.sessionId, undefined);
  assert.equal(session.sessionId, thread.id.split(':').at(-1));
  const input = [{ type: 'text', text: '$scout verify this $unknown' }, { type: 'skill', name: 'scout', path: skill.path }];
  const result = await f.connection.call('turn/start', { threadId: thread.id, input });
  assert.equal(commands(f).at(-1).params.payload.text, `[$scout](<${skill.path}>) verify this $unknown`);
  await until(() => f.notifications.some(notification => notification.method === 'turn/completed' && notification.params.turn.id === result.turn.id));
  const resultHistory = await f.connection.call('thread/turns/list', { threadId: thread.id });
  assert.deepEqual(resultHistory.data[0].items.find(item => item.type === 'userMessage').content, input);
  await assert.rejects(f.connection.call('turn/start', { threadId: thread.id, input: [input[0], { ...input[1], path: '/old/machine/SKILL.md' }] }), /Skill \$scout is unavailable/);
  await assert.rejects(f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: '$missing review' }, { type: 'skill', name: 'missing', path: '/foreign/SKILL.md' }] }), /Skill \$missing is unavailable/);
});

test('ZCode exposes MCP status, account details, and native compaction', async t => {
  const f = await fixture(t), thread = await history(f);
  const mcp = await f.connection.call('mcpServerStatus/list', { threadId: thread.id });
  assert.deepEqual(mcp.data, [{ name: 'scout', status: 'connected', toolCount: 5 }]);
  assert.equal(f.requests.find(request => request.method === 'mcp/list').params.mode, 'connect');
  const account = await f.connection.call('account/read');
  assert.equal(account.account.name, 'Test user');
  await f.connection.call('thread/compact/start', { threadId: thread.id });
  assert.equal(commands(f).at(-1).params.type, 'compact');
  const compacted = await until(() => f.notifications.find(notification => notification.method === 'item/completed' && notification.params.item.type === 'contextCompaction'));
  const started = f.notifications.find(notification => notification.method === 'item/started' && notification.params.item.id === compacted.params.item.id);
  assert.equal(started.params.item.status, 'inProgress');
  const page = await f.connection.call('thread/turns/list', { threadId: thread.id });
  assert.equal(page.data[0].items[0].status, 'completed');
  assert.equal(page.data[0].items[0].origin, 'manual');
});

test('A selected ZCode skill keeps its path through a same-name collision and edit', async t => {
  const f = await fixture(t), thread = await history(f);
  const runtime = await f.connection.runtime(f.directory);
  const [scout] = await runtime.skills();
  const other = { ...scout, path: `${runtime.cwd}/duplicate/SKILL.md` };
  runtime.skills = async () => [scout, other];
  await assert.rejects(f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: '$scout verify this' }] }), /More than one ZCode skill/);
  const text = `[$scout](<${scout.path}>), verify this`;
  const { turn } = await f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text }] });
  assert.equal(commands(f).at(-1).params.payload.text, text);
  await until(() => f.notifications.some(notification => notification.method === 'turn/completed' && notification.params.turn.id === turn.id));
  const page = await f.connection.call('thread/turns/list', { threadId: thread.id });
  const original = page.data[0].items.find(item => item.type === 'userMessage');
  assert.deepEqual(original.content[1], { type: 'skill', name: 'scout', path: scout.path });
  assert.equal(original.content[0].text, '$scout, verify this');
  assert.equal(original.editText, text);
  const firstEdit = await f.connection.call('thread/edit', { threadId: thread.id, beforeTurnId: turn.id, itemId: original.id, input: [{ type: 'text', text: '$scout, verify edited text' }] });
  assert.equal(commands(f).at(-1).params.payload.newText, `[$scout](<${scout.path}>), verify edited text`);
  await until(() => f.notifications.some(notification => notification.method === 'turn/completed' && notification.params.turn.id === firstEdit.turn.id));
  const next = await editableMessage(f, thread);
  await f.connection.call('thread/edit', { ...next, input: [{ type: 'text', text: '$scout—verify an older draft' }] });
  assert.equal(commands(f).at(-1).params.payload.newText, `[$scout](<${scout.path}>)—verify an older draft`);
});

test('ZCode guides the current turn in the selected session and accepts native follow-up delivery', async t => {
  const f = await fixture(t), thread = await history(f);
  assert.ok(zcodeMethods.includes('turn/steer'));
  const { turn } = await f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'hold this input' }] });
  const steer = text => f.connection.call('turn/steer', { threadId: thread.id, expectedTurnId: 'a previous turn', input: [{ type: 'text', text }] });
  assert.equal((await steer('Change direction')).turn.status, 'queued');
  const sent = await until(() => commands(f).find(request => request.params.payload.text === 'Change direction'));
  assert.equal(sent.params.sessionId, 'history-session');
  assert.deepEqual(sent.params.payload, { text: 'Change direction', requestedDelivery: 'guide' });
  const guided = await until(() => f.notifications.find(event => event.method === 'item/started' && event.params.item?.content?.[0]?.text === 'Change direction'));
  assert.equal(guided.params.turnId, turn.id);
  assert.equal((await steer('queue this input')).turn.status, 'queued');
  await assert.rejects(steer('ignore this guide'), /did not accept/);
  await f.connection.call('turn/interrupt', { threadId: thread.id, turnId: turn.id });
  const followUp = await steer('Start a follow-up');
  assert.notEqual(followUp.turn.id, turn.id);
  assert.equal(commands(f).filter(request => request.params.type === 'sendText' && request.params.payload.requestedDelivery === 'guide').length, 4);
});

test('ZCode review enforces Plan permissions with full access selected and guards review history', async t => {
  const f = await fixture(t), thread = await history(f);
  const { turn } = await f.connection.call('review/start', { threadId: thread.id, target: { type: 'uncommittedChanges' }, sandboxPolicy: { type: 'dangerFullAccess' } });
  const { payload } = commands(f).at(-1).params;
  assert.equal(payload.mode, 'build');
  assert.equal(payload.planEnabled, true);
  assert.ok(payload.toolDisallowlist.includes('ExitPlanMode'));
  await assert.rejects(f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'More context' }] }), /Wait for the read-only review/);
  f.send({ action: 'interaction', kind: 'permission', id: 'review-approval' });
  const decline = await until(() => commands(f).find(request => request.params.type === 'resolveInteraction'));
  assert.equal(decline.params.payload.answer.optionId, 'deny');
  assert.ok(!f.notifications.some(notification => notification.method === 'item/commandExecution/requestApproval'));
  await f.connection.call('turn/interrupt', { threadId: thread.id, turnId: turn.id });
  await until(() => f.notifications.some(notification => notification.method === 'turn/completed' && notification.params.turn.id === turn.id));
  const page = await f.connection.call('thread/turns/list', { threadId: thread.id });
  const reviewItem = page.data[0].items.find(item => item.type === 'userMessage');
  assert.equal(reviewItem.canEdit, false);
  await assert.rejects(f.connection.call('thread/edit', { threadId: thread.id, beforeTurnId: turn.id, itemId: reviewItem.id, input: reviewItem.content, sandboxPolicy: { type: 'dangerFullAccess' } }), /Run \/review again/);
  assert.ok(!commands(f).some(request => request.params.type === 'editUserQuery'));
  await f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Ordinary task' }], sandboxPolicy: { type: 'dangerFullAccess' } });
  assert.equal(commands(f).at(-1).params.payload.mode, 'yolo');
});

test('ZCode reconciles a failed review before blocking follow-up messages', async t => {
  for (const stillRunning of [false, true]) await t.test(stillRunning ? 'native review still running' : 'review never started', async t => {
    const f = await fixture(t), thread = await history(f);
    const runtime = await f.connection.runtime(f.directory), original = runtime.request.bind(runtime);
    let failed, turnState = stillRunning ? 'running' : null;
    runtime.request = async (method, params, timeout) => {
      if (method === 'v4/command' && params.payload.toolDisallowlist?.includes('ExitPlanMode')) {
        failed = { commandId: params.commandId, status: 'failed', reasonCode: 'fault.command.executionFailed', message: 'Failed to admit review', revisionAtDecision: 1 };
        return failed;
      }
      if (method === 'v4/commands/query') {
        const [key] = params.commands;
        assert.equal(key.commandId, failed.commandId);
        return { results: [{ key, result: failed, ...(turnState ? { turn: { turnId: 'a-review', state: turnState } } : {}) }] };
      }
      return original(method, params, timeout);
    };
    await assert.rejects(f.connection.call('review/start', { threadId: thread.id, target: { type: 'uncommittedChanges' } }), /Failed to admit review/);
    const followUp = () => f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'An ordinary follow-up' }] });
    if (stillRunning) {
      await assert.rejects(followUp(), /Wait for the read-only review/);
      turnState = 'completedInterrupted';
    }
    assert.ok((await followUp()).turn.id);
  });
});

test('An unrecorded ZCode review unlocks only after a fresh idle snapshot', async t => {
  const f = await fixture(t), thread = await history(f);
  const runtime = await f.connection.runtime(f.directory);
  const topic = 'conversation/' + (await f.connection.target(thread.id)).sessionId;
  const slot = await runtime.subscribe(topic), subscriptionId = slot.subscriptionId;
  const originalRequest = runtime.request.bind(runtime), originalRefresh = runtime.refreshConversation.bind(runtime);
  let failRefresh = true, busy = true, queries = 0, freshSnapshots = 0;
  runtime.request = async (method, params, timeout) => {
    if (method === 'v4/command' && params.payload.toolDisallowlist?.includes('ExitPlanMode')) throw new Error('Lost the review response');
    if (failRefresh && params.topic === topic && ['v4/conversation/subscribe', 'v4/conversation/resync'].includes(method)) throw new Error('Temporary refresh failure');
    if (method === 'v4/commands/query') {
      queries++;
      return { results: [{ key: params.commands[0], result: 'unknown' }] };
    }
    return originalRequest(method, params, timeout);
  };
  runtime.refreshConversation = async (topic, slot) => {
    const refreshed = await originalRefresh(topic, slot);
    if (refreshed) {
      freshSnapshots++;
      if (busy) slot.state.control.activeWorks = [{ kind: 'primaryTurn' }];
    }
    return refreshed;
  };
  await assert.rejects(f.connection.call('review/start', { threadId: thread.id, target: { type: 'uncommittedChanges' } }), /Lost the review response/);
  const followUp = () => f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Follow up after recovery' }] });
  await assert.rejects(followUp(), /Wait for the read-only review/);
  assert.deepEqual([freshSnapshots, queries], [0, 1]);
  const seq = slot.seq;
  f.send({ action: 'tools' });
  await until(() => slot.seq > seq, 'A failed review refresh stopped live updates');
  failRefresh = false;
  await assert.rejects(followUp(), /Wait for the read-only review/);
  assert.deepEqual([freshSnapshots, queries], [1, 3]);
  assert.equal(slot.subscriptionId, subscriptionId);
  busy = false;
  assert.ok((await followUp()).turn.id);
  assert.deepEqual([freshSnapshots, queries], [2, 5]);
});

test('ZCode keeps review approvals blocked when a queued review outruns its deletion', async t => {
  const f = await fixture(t), thread = await history(f);
  const { turn } = await f.connection.call('review/start', { threadId: thread.id, target: { type: 'uncommittedChanges' } });
  const target = await f.connection.target(thread.id), runtime = await f.connection.runtime(f.directory);
  const slot = await runtime.subscribe('conversation/' + target.sessionId);
  const review = runtime.reviews.get(target.sessionId);
  slot.state.queue.items = [{ queueItemId: 'review-queue', sourceCommandId: review.commandId }];
  const request = runtime.request.bind(runtime);
  runtime.request = async (method, params, timeout) => {
    if (method === 'v4/command' && params.type === 'deleteQueueItem') return { status: 'noop', reasonCode: 'queue.itemMissing' };
    return request(method, params, timeout);
  };
  await f.connection.call('queue/delete', { threadId: thread.id, queueItemId: 'review-queue' });
  assert.equal(runtime.reviews.get(target.sessionId), review);
  f.send({ action: 'interaction', kind: 'permission', id: 'review-after-delete' });
  const decline = await until(() => commands(f).find(request => request.params.type === 'resolveInteraction'));
  assert.equal(decline.params.payload.answer.optionId, 'deny');
  assert.ok(!f.notifications.some(notification => notification.method === 'item/commandExecution/requestApproval'));
  await f.connection.call('turn/interrupt', { threadId: thread.id, turnId: turn.id });
  await until(() => !runtime.reviews.has(target.sessionId));
});

async function editableMessage(f, thread) {
  const history = await f.connection.call('thread/turns/list', { threadId: thread.id });
  const turn = history.data.find(turn => turn.items.some(item => item.type === 'userMessage' && item.canEdit));
  assert.ok(turn, 'Native history did not expose an editable user message');
  return { threadId: thread.id, beforeTurnId: turn.id, itemId: turn.items.find(item => item.canEdit).id };
}

test('ZCode usage reads the selected provider without issuing a chat command', async t => {
  const f = await fixture(t);
  assert.ok(zcodeMethods.includes('account/rateLimits/read'));
  const defaultUsage = await f.connection.call('account/rateLimits/read');
  const selected = await f.connection.call('account/rateLimits/read', { model: modelId('fixture', 'model-a') });
  assert.deepEqual(defaultUsage, selected);
  assert.equal(selected.rateLimits.primary.usedPercent, 35);
  assert.equal(selected.plan.expiresAt, 1800010000);
  const usage = f.requests.filter(request => request.method === 'remote-codex/usage');
  assert.equal(usage[0].params.modelSelection, null);
  assert.deepEqual(usage[1].params.modelSelection, { providerId: 'fixture', modelId: 'model-a', options: { reasoningLevel: 'high' } });
  const result = await f.connection.call('account/rateLimitResetCredit/consume', { model: modelId('fixture', 'model-a'), creditId: 'weekly', idempotencyKey: 'attempt', windowEnd: 1800000000 });
  assert.equal(result.outcome, 'reset');
  assert.deepEqual(f.requests.find(request => request.method === 'remote-codex/use-reset').params,
    { modelSelection: usage[1].params.modelSelection, creditId: 'weekly', idempotencyKey: 'attempt', windowEnd: 1800000000 });
  const reset = { model: modelId('fixture', 'model-a'), creditId: 'short', windowEnd: 1800000000 };
  await f.connection.call('account/rateLimitResetCredit/prepare', reset);
  assert.equal(f.requests.at(-1).params.prepareOnly, true);
  await f.connection.call('account/rateLimitResetCredit/consume', { ...reset, ticket: 'checked' });
  assert.equal(f.requests.at(-1).params.ticket, 'checked');
  assert.equal(f.requests.at(-1).params.prepareOnly, undefined);
  assert.deepEqual(commands(f), []);
});

test('ZCode usage maps chat quotas and plan dates and fences an account change', async () => {
  const { readZCodeUsage } = await import('../zcode-usage.mjs');
  const calls = [], scopes = [];
  const quota = { limits: [
    { type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 99 },
    { type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 42, nextResetTime: 1800000000000 },
    { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 10, nextResetTime: 1800000100 }
  ] };
  const plans = [{ status: 'VALID', inCurrentPeriod: true, productId: 'coding-pro', productName: 'GLM Coding Plan Pro', nextRenewTime: '2027-01-15T12:00:00Z', autoRenew: false }];
  const fetcher = async (url, options) => {
    calls.push({ url, authorization: options.headers.Authorization, redirect: options.redirect });
    return { ok: true, json: async () => ({ code: 0, data: url.includes('/quota/') ? quota : plans }) };
  };
  const authenticate = async (_signal, scope) => { scopes.push(scope); return { apiKey: 'fixture-credential', accountScope: 'fixture-account' }; };
  const account = await readZCodeUsage({ family: 'zai', authenticate }, fetcher);
  assert.deepEqual(account, {
    rateLimits: { limitId: 'zcode', primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1800000100 } },
    plan: { name: plans[0].productName, expiresAt: Date.parse(plans[0].nextRenewTime) / 1000, renewsAt: null }
  });
  assert.deepEqual(scopes, [undefined, 'fixture-account']);
  assert.ok(calls.every(call => call.url.startsWith('https://api.z.ai/') && call.authorization === 'fixture-credential' && call.redirect === 'error'));
  await assert.rejects(readZCodeUsage({ family: 'zai', authenticate: async (_signal, scope) => ({ apiKey: 'fixture-credential', accountScope: scope ? 'other-account' : 'first-account' }) }, fetcher), /account changed/);
  const partial = await readZCodeUsage({ family: 'zai', authenticate }, async (...args) => args[0].includes('/subscription/') ? { ok: false, status: 503 } : fetcher(...args));
  assert.equal(partial.rateLimits.primary.usedPercent, 42);
  assert.match(partial.usageMessage, /plan details.*unavailable/);
  await assert.rejects(readZCodeUsage({ family: 'zai', authenticate: async () => { throw new Error('project_token_login_failed'); } }, fetcher), /Reopen Usage to retry/);
  assert.match((await readZCodeUsage({ family: 'custom', authenticate: () => assert.fail('A custom model tried to use account credentials') }, fetcher)).usageMessage, /individual Coding Plan/);
  const scope = async (family, userId, accountScope) => (await readZCodeUsage({
    family, authenticate: async () => ({ apiKey: 'fixture-credential', userId, accountScope })
  }, fetcher)).rateLimits.resetScope;
  const original = await scope('zai', 'first', 'login');
  assert.match(original, /^[a-f0-9]{64}$/);
  assert.equal(await scope('zai', 'first', 'renewed'), original);
  assert.notEqual(await scope('zai', 'second', 'login'), original);
  assert.notEqual(await scope('bigmodel', 'first', 'login'), original);
});

test('ZCode limits the first history page and keeps older turns reachable', async t => {
  const f = await fixture(t), thread = await history(f);
  const newest = await f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'A newer question' }] });
  await until(() => f.notifications.some(notification => notification.method === 'turn/completed' && notification.params.turn.id === newest.turn.id));
  const recent = await f.connection.call('thread/turns/list', { threadId: thread.id, limit: 1 });
  assert.ok(newest.turn.historyEpoch);
  assert.equal(newest.turn.historyEpoch, recent.historyEpoch);
  assert.equal((await f.connection.call('thread/read', { threadId: thread.id })).thread.historyEpoch, recent.historyEpoch);
  assert.deepEqual(recent.data.map(turn => turn.id), [newest.turn.id]);
  assert.ok(recent.nextCursor);
  const older = await f.connection.call('thread/turns/list', { threadId: thread.id, cursor: recent.nextCursor, limit: 25 });
  assert.equal(older.data.length, 1);
  assert.ok(older.data[0].items.some(item => item.text === 'Saved answer'));
  assert.equal(older.nextCursor, null);
});

test('ZCode returns the running task start when the latest page lacks its header', async t => {
  const f = await fixture(t), thread = await history(f);
  const runtime = await f.connection.runtime(f.directory);
  const { state } = runtime.topics.get('conversation/history-session');
  const startedAt = Date.now() - 300000;
  state.control.phase = 'running';
  state.control.activeWorks = [{ kind: 'primaryTurn', startedAt }];
  state.rows.window = [{ rowId: 201, turnId: 'running', kind: 'assistantText', text: 'Working', createdAt: startedAt + 270000 }];
  runtime.request = async () => ({ rows: state.rows.window, hasMore: true });
  const { data: [turn] } = await f.connection.call('thread/turns/list', { threadId: thread.id });
  assert.equal(turn.status, 'inProgress');
  assert.equal(turn.startedAtMs, startedAt);
});

test('ZCode identifies when the raw rows end partway through the oldest turn', async t => {
  const f = await fixture(t), thread = await history(f);
  const runtime = f.connection.runtimes.get(fs.realpathSync(f.directory)).runtime;
  const request = runtime.request.bind(runtime);
  runtime.request = (method, params) => method !== 'v4/conversation/rowsRange' ? request(method, params) : Promise.resolve(params.beforeRowId
    ? { atLogEpoch: 'split-epoch', rows: [{ rowId: 1, turnId: 'split', kind: 'turnHeader', state: 'completedSuccess' }, { rowId: 2, turnId: 'split', kind: 'userInput', text: 'Question' }], hasMore: false }
    : { rows: [{ rowId: 3, turnId: 'split', kind: 'assistantText', text: 'Answer' }], hasMore: true });
  const newer = await f.connection.call('thread/turns/list', { threadId: thread.id, limit: 8 });
  const older = await f.connection.call('thread/turns/list', { threadId: thread.id, cursor: newer.nextCursor, limit: 25 });
  assert.equal(newer.nextCursor, '3');
  assert.equal(newer.data[0].historyStartRowId, 3);
  assert.equal(newer.data[0].historyEndRowId, 3);
  assert.equal(newer.data[0].items[0].historyRowId, 3);
  assert.equal(older.data[0].id, newer.data[0].id);
  assert.equal(older.data[0].historyStartRowId, undefined);
  assert.equal(older.data[0].historyEndRowId, 2);
  assert.equal(older.data[0].items[0].historyRowId, 2);
  const header = await f.connection.call('thread/turns/list', { threadId: thread.id, cursor: newer.nextCursor, limit: 1, itemsView: 'notLoaded' });
  assert.equal(header.historyEpoch, 'split-epoch');
  assert.deepEqual(header.data[0], { ...older.data[0], items: [] });
  assert.equal(header.nextCursor, older.nextCursor);
});

test('ZCode edits its latest user query once through the native atomic command', async t => {
  const f = await fixture(t), thread = await history(f), target = await editableMessage(f, thread);
  assert.ok(zcodeMethods.includes('thread/edit') && !zcodeMethods.includes('thread/revert'));
  const slot = f.connection.runtimes.get(fs.realpathSync(f.directory)).runtime.topics.get('conversation/history-session');
  slot.state.rows.window = slot.state.rows.window.filter(row => row.kind !== 'userInput');
  const result = await f.connection.call('thread/edit', { ...target, input: [{ type: 'text', text: 'Edited question' }], model: modelId('fixture', 'model-a'), effort: 'low', sandboxPolicy: { type: 'dangerFullAccess' }, collaborationMode: { mode: 'plan', settings: { model: modelId('fixture', 'model-a'), reasoning_effort: 'low' } } });
  assert.equal(result.thread.id, thread.id);
  assert.ok(['inProgress', 'completed'].includes(result.turn.status));
  await until(() => f.notifications.some(notification => notification.method === 'turn/completed'));
  const edits = commands(f).filter(request => request.params.type === 'editUserQuery');
  assert.equal(edits.length, 1);
  assert.deepEqual(edits[0].params.payload, { target: { rowId: 2, entityId: 'entity-2' }, newText: 'Edited question', workspaceMode: 'preserve', modelSelection: { providerId: 'fixture', modelId: 'model-a', options: { reasoningLevel: 'low' } }, planEnabled: true, mode: 'yolo' });
  assert.equal(commands(f).filter(request => request.params.type === 'sendText').length, 0);
  assert.ok(f.requests.some(request => request.method === 'v4/conversation/rowsRange' && request.params.beforeRowId === 3 && request.params.limit === 1));
  const items = (await f.connection.call('thread/turns/list', { threadId: thread.id })).data.flatMap(turn => turn.items);
  assert.ok(items.some(item => item.content?.some(part => part.text === 'Edited question')));
  assert.ok(!items.some(item => item.content?.some(part => part.text === 'Saved question')));
});

test('ZCode exposes preserved attachments and permits an edit with only those attachments', async t => {
  const f = await fixture(t), thread = await history(f), target = await editableMessage(f, thread);
  const read = async () => (await f.connection.call('thread/turns/list', { threadId: thread.id })).data
    .flatMap(turn => turn.items).find(item => item.type === 'userMessage');
  assert.equal((await read()).attachmentCount, 1);
  await f.connection.call('thread/edit', { ...target, input: [] });
  const edits = commands(f).filter(request => request.params.type === 'editUserQuery');
  assert.equal(edits.length, 1);
  assert.equal(edits[0].params.payload.newText, '');
  assert.equal(Object.hasOwn(edits[0].params.payload, 'attachments'), false);
  const updated = await read();
  assert.equal(updated.attachmentCount, 1);
  assert.equal(updated.content[0].text, '');
});

test('ZCode edit waits for authoritative projection and retains explicit native rejection', async t => {
  const f = await fixture(t), thread = await history(f), target = await editableMessage(f, thread);
  await assert.rejects(f.connection.call('thread/edit', { ...target, input: [{ type: 'text', text: 'reject edit' }] }), error => {
    assert.match(error.message, /Sign in through ZCode/);
    assert.equal(error.uncertain, undefined);
    return true;
  });
  assert.ok((await f.connection.call('thread/turns/list', { threadId: thread.id })).data.flatMap(turn => turn.items).some(item => item.content?.some(part => part.text === 'Saved question')));
  let settled = false;
  const editing = f.connection.call('thread/edit', { ...target, input: [{ type: 'text', text: 'wait for edit projection' }] }).then(result => { settled = true; return result; });
  await until(() => commands(f).some(request => request.params.type === 'editUserQuery' && request.params.payload.newText === 'wait for edit projection'));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(settled, false, 'Native command ACK was mistaken for a projected edited turn');
  f.send({ action: 'publish-edit' });
  assert.ok((await editing).turn.id);
  assert.equal(commands(f).filter(request => request.params.type === 'sendText').length, 0);
});

test('ZCode edit rejects active, queued and unsupported inputs before changing history', async t => {
  const f = await fixture(t), thread = await history(f), original = await editableMessage(f, thread);
  await assert.rejects(f.connection.call('thread/edit', { ...original, itemId: original.itemId + 'invalid', input: [{ type: 'text', text: 'Bad target' }] }), /Reopen the message editor/);
  await assert.rejects(f.connection.call('thread/edit', { ...original, beforeTurnId: 'another-turn', input: [{ type: 'text', text: 'Bad turn' }] }), /latest user message/);
  await assert.rejects(f.connection.call('thread/edit', { ...original, input: [{ type: 'skill', name: 'unsupported' }] }), /Skill \$unsupported is unavailable/);
  assert.equal(commands(f).length, 0);
  const running = await f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'hold this input' }] });
  await assert.rejects(f.connection.call('thread/edit', { ...original, input: [{ type: 'text', text: 'While running' }] }), /Wait for the running task/);
  await f.connection.call('turn/interrupt', { threadId: thread.id, turnId: running.turn.id });
  await until(() => f.notifications.some(notification => notification.method === 'turn/completed' && notification.params.turn.status === 'interrupted'));
  await assert.rejects(f.connection.call('thread/edit', { ...original, input: [{ type: 'text', text: 'Older query' }] }), /latest user message/);
  const target = await editableMessage(f, thread), state = f.connection.runtimes.get(fs.realpathSync(f.directory)).runtime.topics.get('conversation/history-session').state;
  state.queue.items = [{ sourceCommandId: 'accepted', text: 'Preserve queued message' }];
  await assert.rejects(f.connection.call('thread/edit', { ...target, input: [{ type: 'text', text: 'While queued' }] }), /native queued messages/);
  assert.equal(commands(f).filter(request => request.params.type === 'editUserQuery').length, 0);
});

test('ZCode accepted edit queue and post-cut failure cannot trigger a second submission', async t => {
  for (const text of ['queue edited input', 'fail edit after cut']) await t.test(text, async t => {
    const f = await fixture(t), thread = await history(f), target = await editableMessage(f, thread);
    const editing = f.connection.call('thread/edit', { ...target, input: [{ type: 'text', text }] });
    if (text === 'queue edited input') assert.equal((await editing).turn.status, 'queued');
    else await assert.rejects(editing, error => {
      assert.equal(error.uncertain, true);
      assert.match(error.message, /^Edit may have been submitted; check conversation history before retrying\./);
      return true;
    });
    assert.equal(commands(f).filter(request => request.params.type === 'editUserQuery').length, 1);
    assert.equal(commands(f).filter(request => request.params.type === 'sendText').length, 0);
  });
});

test('ZCode uses native catalogs and stored V4 history without running inference', async t => {
  const f = await fixture(t);
  assert.equal(f.connection.ready, true);
  assert.ok(f.invocations.every(invocation => !invocation[2]?.shell));
  const models = await f.connection.call('model/list', { limit: 100 });
  assert.ok(models.data.some(model => model.model === modelId('fixture', 'model-a')));
  const thread = await history(f);
  const result = await f.connection.call('thread/turns/list', { threadId: thread.id, limit: 50 });
  const items = result.data.flatMap(turn => turn.items);
  assert.ok(items.some(item => item.type === 'userMessage' && item.content.some(part => part.text === 'Saved question')));
  assert.ok(items.some(item => item.type === 'agentMessage' && item.text === 'Saved answer'));
  assert.equal(f.notifications.filter(notification => notification.method === 'turn/completed').length, 0, 'Opening saved history announced an old completion');
  assert.equal(commands(f).length, 0);
  assert.ok(f.requests.filter(request => request.method === 'v4/conversation/subscribe').every(request => request.params.clientMode === 'desktop-continuous'));
});

test('ZCode creates chats and streams authoritative turns instead of completing on command ACK', async t => {
  const f = await fixture(t);
  const created = await f.connection.call('thread/start', { cwd: f.directory, model: modelId('fixture', 'model-a') });
  assert.ok(created.thread.id);
  const before = f.notifications.length;
  const result = await f.connection.call('turn/start', { threadId: created.thread.id, commandId: 'original-command', model: modelId('fixture', 'model-a'), input: [{ type: 'text', text: 'Say hello' }] });
  assert.ok(result.turn.id);
  const [prompt] = result.turn.items;
  assert.ok(prompt.id && prompt.type === 'userMessage' && prompt.content[0].text === 'Say hello');
  await until(() => f.notifications.slice(before).some(notification => notification.method === 'turn/completed'));
  const events = f.notifications.slice(before);
  assert.equal(events.filter(notification => notification.method === 'turn/completed').length, 1);
  assert.ok(events.some(notification => notification.method === 'item/agentMessage/delta' && notification.params.delta.includes('世界')));
  assert.ok(events.some(notification => notification.method === 'item/completed' && notification.params.item?.type === 'agentMessage' && notification.params.item.text === 'Hello 世界🙂'));
  assert.ok(events.findIndex(notification => notification.method === 'turn/started') < events.findIndex(notification => notification.method === 'turn/completed'));
  const send = await until(() => commands(f).find(request => request.params.type === 'sendText'));
  assert.equal(send.params.payload.text, 'Say hello');
  assert.equal(send.params.payload.requestedDelivery, undefined);
  assert.equal(send.params.commandId, 'original-command');
  assert.ok(send.params.clientId);
  assert.equal(events.find(event => event.method === 'turn/started').params.turn.historyEpoch, result.turn.historyEpoch);
  const completed = events.find(notification => notification.method === 'turn/completed');
  assert.equal(result.turn.sourceCommandId, send.params.commandId);
  assert.equal(events.find(event => event.method === 'item/started' && event.params.item.type === 'userMessage').params.sourceCommandId, send.params.commandId);
  assert.equal(completed.params.turn.sourceCommandId, send.params.commandId);
  const stored = (await f.connection.call('thread/turns/list', { threadId: created.thread.id })).data[0];
  assert.equal(stored.sourceCommandId, send.params.commandId);
});

test('ZCode retains the running turn owner when a different prompt is acknowledged', async t => {
  const f = await fixture(t), thread = await history(f);
  const runtime = f.connection.runtimes.get(fs.realpathSync(f.directory)).runtime;
  const { state } = runtime.topics.get('conversation/history-session');
  state.rows.window = [
    { kind: 'turnHeader', rowId: 1, turnId: 1, state: 'running', sourceCommandId: 'owner' },
    { kind: 'userInput', rowId: 2, turnId: 1, text: 'Ask', sourceCommandId: 'follow-up' }
  ];
  runtime.command = async () => ({ status: 'accepted', commandId: 'follow-up', result: { delivery: 'startNow' } });
  const { turn } = await f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Ask' }] });
  assert.equal(turn.sourceCommandId, 'owner');
  await assert.rejects(f.connection.call('turn/start', { threadId: thread.id, workflowStep: true, input: [{ type: 'text', text: 'Ask' }] }), /another task/);
});

test('ZCode cancels only its workflow command when queue state arrives after acknowledgement', async t => {
  const f = await fixture(t), thread = await history(f);
  const runtime = f.connection.runtimes.get(fs.realpathSync(f.directory)).runtime;
  const state = runtime.topics.get('conversation/history-session').state;
  const send = () => f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'queue this input' }], workflowStep: true });
  const pending = assert.rejects(send(), /step was removed/);
  await until(() => commands(f).some(r => r.params.type === 'sendText'));
  const command = commands(f).at(-1).params;
  await until(() => runtime.listenerCount('state') > 0);
  state.queue.items = [{ queueItemId: 'other', sourceCommandId: 'someone-else' }, { queueItemId: 'target', sourceCommandId: command.commandId }];
  runtime.emit('state');
  await pending;
  assert.deepEqual(commands(f).filter(r => r.params.type === 'deleteQueueItem').map(r => r.params.payload), [{ queueItemId: 'target' }]);
  await assert.rejects(send(), /native queued messages/);
  assert.equal(commands(f).filter(r => r.params.type === 'sendText').length, 1);
});

test('ZCode refreshes stale workflow cancellation and follows only the original command', async t => {
  const f = await fixture(t);
  await history(f);
  const runtime = f.connection.runtimes.get(fs.realpathSync(f.directory)).runtime;
  const slot = runtime.topics.get('conversation/history-session');
  for (const outcome of ['queued', 'running', 'stale']) {
    slot.state.queue.items = [{ sourceCommandId: 'target', queueItemId: 'first' }];
    slot.state.control.activeWorks = [];
    const calls = [];
    runtime.command = async (session, type, payload) => {
      calls.push([type, payload]);
      if (calls.length === 1 || outcome === 'stale') throw Object.assign(new Error('stale revision'), { nativeStatus: 'stale' });
      return { status: 'accepted' };
    };
    runtime.refreshConversation = async (topic, current) => {
      assert.equal(topic, 'conversation/history-session');
      assert.equal(current, slot);
      calls.push(['refresh']);
      slot.state.queue.items = [{ sourceCommandId: 'other', queueItemId: 'first' }];
      slot.state.control.activeWorks = [{ sourceCommandId: 'other', foregroundExecutionId: 'unrelated' }];
      if (outcome === 'running') slot.state.control.activeWorks.push({ sourceCommandId: 'target', foregroundExecutionId: 'started' });
      else slot.state.queue.items.push({ sourceCommandId: 'target', queueItemId: 'second' });
      return true;
    };
    const cancellation = runtime.cancelQueuedStep('history-session', slot, 'target');
    if (outcome === 'stale') await assert.rejects(cancellation, /stale revision/);
    else await cancellation;
    assert.deepEqual(calls, [
      ['deleteQueueItem', { queueItemId: 'first' }], ['refresh'],
      outcome === 'running' ? ['stop', { expectedForegroundExecutionId: 'started' }] : ['deleteQueueItem', { queueItemId: 'second' }]
    ]);
  }
});

test('ZCode targets the matching execution when a workflow queue item starts before cancellation', async t => {
  const f = await fixture(t);
  await history(f);
  const runtime = f.connection.runtimes.get(fs.realpathSync(f.directory)).runtime;
  const slot = runtime.topics.get('conversation/history-session');
  slot.state.queue.items = [{ sourceCommandId: 'target', queueItemId: 'queued' }];
  const calls = [];
  runtime.command = async (session, type, payload) => {
    calls.push({ type, payload });
    if (type === 'deleteQueueItem') {
      slot.state.control.activeWorks = [{ sourceCommandId: 'other', foregroundExecutionId: 'unrelated' }, { sourceCommandId: 'target', foregroundExecutionId: 'correct' }];
      return { status: 'noop' };
    }
    return { status: 'accepted' };
  };
  await runtime.cancelQueuedStep('history-session', slot, 'target');
  assert.deepEqual(calls, [
    { type: 'deleteQueueItem', payload: { queueItemId: 'queued' } },
    { type: 'stop', payload: { expectedForegroundExecutionId: 'correct' } }
  ]);
});

test('ZCode rejected inputs fail explicitly and accepted native queued inputs are not resubmitted', async t => {
  const f = await fixture(t), thread = await history(f);
  await assert.rejects(f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'reject this input' }] }), /Fixture rejected input|guard.fixture/);
  const before = f.notifications.length;
  await f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'queue this input' }] });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(commands(f).filter(request => request.params.type === 'sendText' && request.params.payload.text === 'queue this input').length, 1);
  assert.equal(f.notifications.slice(before).filter(notification => notification.method === 'turn/completed').length, 0);
  const state = f.connection.runtimes.get(fs.realpathSync(f.directory)).runtime.topics.get('conversation/history-session').state;
  state.queue = { autoDrain: false, items: [{ queueItemId: 'accepted-message', text: 'queue this input' }] };
  const paused = await f.connection.call('thread/read', { threadId: thread.id });
  assert.equal(paused.thread.status.type, 'idle');
  assert.equal(paused.queuedMessageCount, 1);
  state.queue.items = [];
  assert.equal((await f.connection.call('thread/resume', { threadId: thread.id })).queuedMessageCount, 0);
  assert.equal(commands(f).filter(request => request.params.type === 'sendText' && request.params.payload.text === 'queue this input').length, 1);
});

test('ZCode questions preserve answers and permission acceptance grants only the advertised one-time option', async t => {
  const f = await fixture(t), thread = await history(f);
  f.send({ action: 'interaction', kind: 'userInput', id: 'question-1' });
  const question = await until(() => f.notifications.find(notification => notification.method === 'item/tool/requestUserInput'));
  assert.match(question.params.questions[0].question, /fixture option/);
  const id = question.params.questions[0].id;
  await f.connection.respond(question.id, { answers: { [id]: { answers: ['Alpha'] } } });
  const answer = await until(() => commands(f).find(request => request.params.type === 'resolveInteraction' && request.params.payload.interactionId === 'question-1'));
  assert.deepEqual(answer.params.payload.answer.content.answers, { 'Which fixture option?': 'alpha' });
  f.send({ action: 'interaction', kind: 'userInput', id: 'question-2', questions: [
    { question: 'Which files?', multiSelect: true, options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
    { question: 'Notes?' }
  ] });
  const multi = await until(() => f.notifications.find(n => n.method === 'item/tool/requestUserInput' && n.id !== question.id));
  assert.equal(multi.params.questions[0].multiSelect, true);
  await f.connection.respond(multi.id, { answers: { 0: { answers: ['A', 'B'] }, 1: { answers: ['Keep both'] } } });
  const answered = await until(() => commands(f).find(r => r.params.type === 'resolveInteraction' && r.params.payload.interactionId === 'question-2'));
  assert.deepEqual(answered.params.payload.answer.content.answers, { 'Which files?': ['a', 'b'], 'Notes?': 'Keep both' });
  f.send({ action: 'interaction', kind: 'permission', id: 'permission-1' });
  const approval = await until(() => f.notifications.find(notification => notification.method === 'item/commandExecution/requestApproval'));
  assert.equal(approval.params.command, 'echo fixture');
  await f.connection.respond(approval.id, { decision: 'accept' });
  const grant = await until(() => commands(f).find(request => request.params.type === 'resolveInteraction' && request.params.payload.interactionId === 'permission-1'));
  assert.equal(grant.params.payload.answer.optionId, 'allow-once');
  assert.equal(grant.params.sessionId, answer.params.sessionId);
  f.send({ action: 'interaction', kind: 'permission', id: 'permission-denied' });
  const refusal = await until(() => f.notifications.find(notification => notification.method === 'item/commandExecution/requestApproval' && notification.id !== approval.id));
  await f.connection.rejectRequest(refusal.id);
  const deny = await until(() => commands(f).find(request => request.params.type === 'resolveInteraction' && request.params.payload.interactionId === 'permission-denied'));
  assert.equal(deny.params.payload.answer.optionId, 'deny');
  assert.ok(thread.id);
});

test('ZCode stop targets the current foreground execution and waits for an interrupted projection', async t => {
  const f = await fixture(t), thread = await history(f);
  const before = f.notifications.length;
  await f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'hold this input' }] });
  const started = await until(() => f.notifications.slice(before).find(notification => notification.method === 'turn/started'));
  await f.connection.call('turn/interrupt', { threadId: thread.id, turnId: started.params.turn.id });
  const stopped = await until(() => f.notifications.find(notification => notification.method === 'turn/completed' && notification.params.turn.status === 'interrupted'));
  assert.equal(stopped.params.turn.id, started.params.turn.id);
  assert.equal(stopped.params.turn.items[0].content[0].text, 'hold this input');
  const command = await until(() => commands(f).find(request => request.params.type === 'stop'));
  assert.ok(command.params.payload.expectedForegroundExecutionId);
});

test('ZCode recovers sequence gaps from snapshots and reassembles fragmented UTF-8 frames', async t => {
  const f = await fixture(t), thread = await history(f);
  f.send({ action: 'gap' });
  await until(() => f.requests.some(request => request.method === 'v4/conversation/resync') || f.requests.filter(request => request.method === 'v4/conversation/subscribe' && request.params.topic === 'conversation/history-session').length > 1);
  await until(async () => (await f.connection.call('thread/read', { threadId: thread.id, includeTurns: false })).thread.name === 'Recovered after gap');
  const changes = () => f.notifications.filter(event => event.method === 'thread/historyChanged' && event.params.threadId === thread.id);
  assert.equal(changes().length, 1);
  f.send({ action: 'fragment' });
  await until(() => changes().length === 2);
  const turns = await f.connection.call('thread/turns/list', { threadId: thread.id, limit: 50 });
  assert.ok(turns.data.flatMap(turn => turn.items).some(item => item.text === 'Recovered 世界🙂'));
});

test('ZCode disconnected calls fail and reconnect replaces only its own child', async t => {
  const f = await fixture(t);
  const thread = await history(f);
  const old = f.children[0];
  f.connection.disconnect();
  assert.equal(f.connection.ready, false);
  await assert.rejects(f.connection.call('thread/read', { threadId: thread.id }), /connect|closed|disconnected/i);
  await f.connection.connect({ mode: 'local', localCwd: f.directory, executablePath: process.execPath });
  assert.equal(f.connection.ready, true);
  assert.notEqual(f.children.at(-1), old);
});

test('ZCode scopes identical native session and question IDs to their workspace processes', async t => {
  const f = await fixture(t), first = await history(f);
  const other = path.join(f.directory, 'second workspace'); fs.mkdirSync(other);
  await f.connection.call('thread/start', { cwd: other });
  const second = (await f.connection.call('thread/read', { threadId: threadId(other, 'history-session'), includeTurns: false })).thread;
  assert.notEqual(first.id, second.id);
  assert.equal(f.children.length, 2);
  for (const child of f.children) child.send({ action: 'interaction', kind: 'userInput', id: 'same-question', sessionId: 'history-session' });
  const questions = await until(() => {
    const values = f.notifications.filter(notification => notification.method === 'item/tool/requestUserInput');
    return values.length === 2 && values;
  });
  assert.notEqual(questions[0].id, questions[1].id);
  for (const [index, thread] of [first, second].entries()) {
    const question = questions.find(question => question.params.threadId === thread.id);
    assert.ok(question);
    await f.connection.respond(question.id, { answers: { [question.params.questions[0].id]: { answers: [index ? 'Beta' : 'Alpha'] } } });
  }
  for (const [index, child] of f.children.entries()) {
    const answer = await until(() => f.requestsFor(child).find(request => request.method === 'v4/command' && request.params.type === 'resolveInteraction'));
    assert.equal(answer.params.sessionId, 'history-session');
    assert.ok(JSON.stringify(answer.params.payload.answer).includes(index ? 'beta' : 'alpha'));
  }
});

test('ZCode uploads image bytes through native attachment transactions before submitting their references', async t => {
  const f = await fixture(t), thread = await history(f);
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jzXcAAAAASUVORK5CYII=', 'base64');
  await f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Describe the fixture image' }, { type: 'image', url: 'data:image/png;base64,' + bytes.toString('base64') }] });
  const upload = await until(() => f.requests.find(request => request.method === 'v4/attachment/begin'));
  assert.equal(upload.params.mime, 'image/png');
  assert.equal(upload.params.totalBytes, bytes.length);
  const chunks = f.requests.filter(request => request.method === 'v4/attachment/chunk').map(request => Buffer.from(request.params.dataBase64, 'base64'));
  assert.deepEqual(Buffer.concat(chunks), bytes);
  const send = await until(() => commands(f).find(request => request.params.type === 'sendText'));
  assert.equal(send.params.payload.attachments.length, 1);
  assert.equal(send.params.payload.attachments[0].bytes, bytes.length);
  assert.equal(send.params.payload.attachments[0].mime, 'image/png');
  assert.ok(send.params.payload.attachments[0].ref.startsWith('/fixture-upload/'));
  assert.ok(f.requests.findIndex(request => request.method === 'v4/attachment/commit') < f.requests.indexOf(send));
});

test('ZCode preserves command output and structured file diffs in the normal activity view', async t => {
  const f = await fixture(t); await history(f);
  f.send({ action: 'tools' });
  const command = await until(() => f.notifications.find(notification => notification.method === 'item/completed' && notification.params.item?.type === 'commandExecution'));
  assert.equal(command.params.item.command, 'printf fixture');
  assert.equal(command.params.item.aggregatedOutput, 'fixture output');
  assert.equal(command.params.item.status, 'completed');
  const change = await until(() => f.notifications.find(notification => notification.params.item?.type === 'fileChange'));
  assert.equal(path.basename(change.params.item.changes[0].path), 'example.ts');
  assert.match(change.params.item.changes[0].diff, /@@ -1,1 \+1,1 @@/);
  assert.match(change.params.item.changes[0].diff, /\+const count = 2;/);
});

test('ZCode uses each model\'s native default reasoning when no effort was selected', async t => {
  const f = await fixture(t);
  const created = await f.connection.call('thread/start', { cwd: f.directory, model: modelId('fixture', 'model-a') });
  const create = await until(() => commands(f).find(request => request.params.type === 'createSession'));
  assert.equal(create.params.payload.config.modelSelection.options.reasoningLevel, 'high');
  await f.connection.call('turn/start', { threadId: created.thread.id, model: modelId('fixture', 'model-a'), input: [{ type: 'text', text: 'Use default reasoning' }] });
  const send = await until(() => commands(f).find(request => request.params.type === 'sendText'));
  assert.equal(send.params.payload.modelSelection.options.reasoningLevel, 'high');
  await f.connection.call('turn/start', { threadId: created.thread.id, effort: 'low', input: [{ type: 'text', text: 'Use the chosen reasoning with the default model' }] });
  const chosen = await until(() => commands(f).filter(request => request.params.type === 'sendText').at(1));
  assert.equal(chosen.params.payload.modelSelection.options.reasoningLevel, 'low');
  const before = commands(f).length;
  await assert.rejects(f.connection.call('turn/start', { threadId: created.thread.id, model: modelId('fixture', 'model-a'), effort: 'unsupported', input: [{ type: 'text', text: 'Invalid reasoning' }] }), /reasoning|support/i);
  assert.equal(commands(f).length, before);
});

test('ZCode local folder entries expose the app\'s fileName field and file reads preserve bytes', async t => {
  const f = await fixture(t);
  const file = path.join(f.directory, 'fixture file.txt'); fs.writeFileSync(file, 'Fixture 世界🙂');
  fs.mkdirSync(path.join(f.directory, 'fixture folder'));
  const listing = await f.connection.call('fs/readDirectory', { path: f.directory });
  assert.ok(listing.entries.some(entry => entry.fileName === 'fixture file.txt' && !entry.isDirectory));
  assert.ok(listing.entries.some(entry => entry.fileName === 'fixture folder' && entry.isDirectory));
  const result = await f.connection.call('fs/readFile', { path: file });
  assert.equal(Buffer.from(result.dataBase64, 'base64').toString(), 'Fixture 世界🙂');
});

test('ZCode accepts native tool-output and subagent-summary streaming paths without disconnecting', async t => {
  const f = await fixture(t), thread = await history(f);
  const runtime = [...f.connection.runtimes.values()][0].runtime;
  const slot = runtime.topics.get('conversation/history-session'), initialRow = slot.state.rows.window[0];
  let originalTool;
  f.connection.on('notification', notification => {
    if (notification.params.item?.aggregatedOutput === 'First') originalTool = slot.state.rows.window.find(row => row.toolCallId === 'stream-fixture');
  });
  f.send({ action: 'stream-paths' });
  await until(() => f.notifications.some(notification => notification.method === 'item/commandExecution/outputDelta' && notification.params.delta === ' output'));
  assert.equal(slot.state.rows.window[0], initialRow);
  assert.equal(originalTool.output.text, 'First');
  assert.equal(slot.state.rows.window.find(row => row.toolCallId === 'stream-fixture').output.text, 'First output');
  assert.equal(f.connection.ready, true);
  assert.equal(f.notifications.some(notification => notification.method === 'connection/closed'), false);
  const result = await f.connection.call('thread/turns/list', { threadId: thread.id });
  const turn = result.data.find(turn => turn.items.some(item => item.aggregatedOutput === 'First output'));
  const item = turn.items.find(item => item.aggregatedOutput === 'First output');
  const delta = f.notifications.find(notification => notification.method === 'item/commandExecution/outputDelta').params;
  assert.equal(delta.offset, 'First'.length);
  assert.equal(delta.historyEpoch, item.historyEpoch);
  assert.equal(delta.historySequence, item.historySequence);
  const read = await f.connection.call('thread/items/read', { threadId: thread.id, turnId: turn.id, itemIds: [item.id] });
  assert.deepEqual(read.data, [{ turnId: turn.id, item }]);
  const window = slot.state.rows;
  slot.state.rows = { ...window, window: window.window.filter(row => row.rowId !== item.historyRowId) };
  const older = await f.connection.call('thread/items/read', { threadId: thread.id, turnId: turn.id, itemIds: [item.id] });
  slot.state.rows = window;
  assert.deepEqual(older.data, read.data);
  assert.equal(f.requests.filter(request => request.method === 'v4/conversation/rowsRange').at(-1).params.limit, 1);
  assert.deepEqual((await f.connection.call('thread/items/read', { threadId: thread.id, turnId: 'other-turn', itemIds: [item.id] })).data, []);
  await assert.rejects(f.connection.call('thread/items/read', { threadId: thread.id, turnId: turn.id, itemIds: ['r:other:2'] }), /Invalid ZCode message identity/);
});

test('ZCode invalidates transcript fragments when the log epoch changes without new rows', () => {
  const connection = new ZCodeConnection(), events = [];
  connection.on('notification', ({ method, params }) => {
    if (method === 'thread/historyChanged') events.push(params.threadId);
  });
  const previous = { sessionId: 'fixture', seq: 1, logEpoch: 'one', rows: { window: [] }, control: { phase: 'idle' } };
  connection.project({ cwd: '/tmp' }, { ...previous, seq: 2 }, previous);
  assert.equal(events.length, 0);
  connection.project({ cwd: '/tmp' }, { ...previous, seq: 3, logEpoch: 'two' }, previous);
  assert.equal(events.length, 1);
  assert.match(events[0], /:fixture$/);
});

test('ZCode completion uses the same snapshot for queued, promoted and finished work', () => {
  const connection = new ZCodeConnection(), results = [];
  connection.on('notification', ({ method, params }) => {
    if (method === 'turn/completed') results.push(params.workContinues);
  });
  const row = { rowId: 1, turnId: 1, kind: 'turnHeader', state: 'running', sourceCommandId: 'first' };
  const previous = { sessionId: 'fixture', seq: 1, rows: { window: [row] }, control: { phase: 'running' } };
  const completed = { ...row, state: 'completedSuccess' };
  const running = { ...row, rowId: 2, turnId: 2, sourceCommandId: 'next' };
  for (const [items, window] of [[[{ queueItemId: 'next' }], [completed]], [[], [completed, running]], [[], [completed]]]) {
    connection.project({ cwd: '/tmp', reviews: new Map() }, { ...previous, seq: 2,
      queue: { items, autoDrain: true }, rows: { window }
    }, previous);
  }
  assert.deepEqual(results, [true, true, false]);
});

test('ZCode announces a corrected owner even if the turn ends in the same update', () => {
  const connection = new ZCodeConnection(), events = [];
  connection.on('notification', ({ method, params }) => {
    if (params.turn) events.push([method, params.turn.sourceCommandId]);
  });
  const row = { rowId: 1, turnId: 1, kind: 'turnHeader', state: 'running', sourceCommandId: 'first' };
  const previous = { sessionId: 'fixture', seq: 1, logEpoch: 'log', rows: { window: [row] }, control: { phase: 'running' } };
  connection.project({ cwd: '/tmp', reviews: new Map() }, { ...previous, seq: 2, rows: { window: [
    { ...row, state: 'completedSuccess', sourceCommandId: 'other' }
  ] } }, previous);
  assert.deepEqual(events, [['turn/commandUpdated', 'other'], ['turn/completed', 'other']]);
});

test('ZCode matches interrupted prompts by command and falls back to the first input per turn', () => {
  const connection = new ZCodeConnection(), completed = [];
  connection.on('notification', ({ method, params }) => {
    if (method === 'turn/completed') completed.push([params.turn.sourceCommandId, params.turn.items?.[0].content[0].text]);
  });
  const previous = { sessionId: 'fixture', seq: 1, rows: { window: [] }, control: { phase: 'idle' } };
  const window = [
    { rowId: 1, turnId: 1, kind: 'turnHeader', state: 'failed', sourceCommandId: 'a' },
    { rowId: 2, turnId: 1, kind: 'userInput', sourceCommandId: 'other', text: 'Other input' },
    { rowId: 3, turnId: 1, kind: 'userInput', sourceCommandId: 'a', text: 'First prompt' },
    { rowId: 4, turnId: 2, kind: 'turnHeader', state: 'completedInterrupted' },
    { rowId: 5, productTurnId: '2', kind: 'userInput', sourceCommandId: 'b', text: 'Second prompt' },
    { rowId: 6, turnId: 2, kind: 'userInput', sourceCommandId: 'guide', text: 'Steer' }
  ];
  connection.project({ cwd: '/tmp', reviews: new Map() }, { ...previous, seq: 2, rows: { window } }, previous);
  assert.deepEqual(completed, [['a', 'First prompt'], ['b', 'Second prompt']]);
});

test('ZCode streams appended command and reasoning text but replaces changed output and metadata', () => {
  const connection = new ZCodeConnection(), notifications = [];
  connection.on('notification', notification => notifications.push(notification));
  const runtime = { cwd: '/tmp', reviews: new Map() };
  let rows = [
    { rowId: 1, turnId: 'turn', kind: 'toolCall', toolName: 'Bash', status: 'running', input: { command: 'echo fixture' }, output: { text: 'x'.repeat(1024 * 1024) } },
    { rowId: 2, turnId: 'turn', kind: 'reasoning', state: 'running', text: 'First thought' }
  ];
  let previous = { sessionId: 'fixture', seq: 1, logEpoch: 'fixture-epoch', rows: { window: rows }, meta: {}, control: { phase: 'running' }, pendingInteractions: [], queue: { items: [] } };
  const project = next => {
    const state = { ...previous, seq: previous.seq + 1, rows: { window: next } };
    connection.project(runtime, state, previous);
    previous = state; rows = next;
  };
  project([{ ...rows[0], output: { text: rows[0].output.text + ' appended' } }, { ...rows[1], text: rows[1].text + ' continued' }]);
  assert.deepEqual(notifications.map(({ method, params }) => [method, params.delta]), [
    ['item/commandExecution/outputDelta', ' appended'], ['item/reasoning/summaryTextDelta', ' continued']
  ]);
  assert.deepEqual(notifications.map(({ params }) => [params.offset, params.baseSequence, params.previousSequence, params.historySequence]), [
    [1024 * 1024, 1, 1, 2], ['First thought'.length, 1, 1, 2]
  ]);
  notifications.length = 0;
  project([rows[0], { ...rows[1], text: rows[1].text + ' again' }]);
  project([{ ...rows[0], output: { text: rows[0].output.text + ' again' } }, rows[1]]);
  assert.equal(notifications[1].params.baseSequence, 2);
  assert.equal(notifications[1].params.previousSequence, 3);
  notifications.length = 0;
  project([{ ...rows[0], output: { text: 'Replaced output' } }, { ...rows[1], text: 'Replaced thought' }]);
  assert.equal(notifications[0].params.item.aggregatedOutput, 'Replaced output');
  assert.deepEqual(notifications[1].params.item.summary, ['Replaced thought']);
  notifications.length = 0;
  project([{ ...rows[0], status: 'completed', output: { text: 'Replaced output plus final text' } }, { ...rows[1], state: 'complete', text: 'Replaced thought plus final text' }]);
  assert.deepEqual(notifications.map(notification => notification.method), ['item/completed', 'item/completed']);
  assert.equal(notifications[0].params.item.status, 'completed');
  assert.deepEqual(notifications[1].params.item.summary, ['Replaced thought plus final text']);
});

test('ZCode ignores row updates outside the loaded window and keeps applying later state', async t => {
  const f = await fixture(t), thread = await history(f);
  f.send({ action: 'outside-window' });
  await until(() => f.notifications.some(notification => notification.method === 'thread/name/updated' && notification.params.threadName === 'Kept after outside-window deltas'));
  assert.equal(f.connection.ready, true);
  const result = await f.connection.call('thread/turns/list', { threadId: thread.id });
  const text = JSON.stringify(result.data);
  assert.ok(text.includes('Saved answer'));
  assert.ok(!text.includes('Do not show this') && !text.includes('Do not insert this'));
  assert.equal(f.notifications.some(notification => /Do not (show|insert) this/.test(notification.params.item?.text || '')), false);
  assert.equal(f.notifications.some(notification => notification.method === 'connection/closed'), false);
});

test('a failed ZCode workspace leaves another workspace\'s running chat and child alive', async t => {
  const f = await fixture(t), first = await history(f);
  const other = path.join(f.directory, 'healthy workspace'); fs.mkdirSync(other);
  await f.connection.call('thread/start', { cwd: other });
  const second = (await f.connection.call('thread/read', { threadId: threadId(other, 'history-session'), includeTurns: false })).thread;
  await f.connection.call('turn/start', { threadId: first.id, input: [{ type: 'text', text: 'hold this input' }] });
  await f.connection.call('turn/start', { threadId: second.id, input: [{ type: 'text', text: 'hold this input' }] });
  const running = await until(() => f.notifications.find(notification => notification.method === 'turn/started' && notification.params.threadId === second.id));
  const healthy = f.children[1];
  f.children[0].send({ action: 'close' });
  await until(() => f.notifications.some(notification => notification.method === 'error' && notification.params.threadId === first.id));
  assert.equal(f.connection.ready, true);
  assert.equal(healthy.exitCode, null); assert.equal(healthy.signalCode, null);
  assert.equal(f.notifications.some(notification => notification.method === 'connection/closed'), false);
  await f.connection.call('turn/interrupt', { threadId: second.id, turnId: running.params.turn.id });
  await until(() => f.notifications.some(notification => notification.method === 'turn/completed' && notification.params.threadId === second.id && notification.params.turn.status === 'interrupted'));
});

test('ZCode reports provider failures after admission as failed turns with visible error details', async t => {
  const f = await fixture(t), thread = await history(f);
  await f.connection.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'fail after admission' }] });
  const failed = await until(() => f.notifications.find(notification => notification.method === 'turn/completed' && notification.params.turn.status === 'failed'));
  assert.equal(failed.params.threadId, thread.id);
  assert.equal(failed.params.turn.error.message, 'Fixture provider request failed');
  assert.equal(f.connection.ready, true);
});

test('ZCode thread and turn identities fit app storage limits even for deep workspace paths', async t => {
  const f = await fixture(t);
  const cwd = path.join(f.directory, ...Array.from({ length: 3 }, (_, index) => 'long workspace ' + index + 'x'.repeat(80)));
  fs.mkdirSync(cwd, { recursive: true });
  const created = await f.connection.call('thread/start', { cwd, model: modelId('fixture', 'model-a') });
  assert.ok(agentId('zcode', 'thread', created.thread.id).length <= 200);
  const sent = await f.connection.call('turn/start', { threadId: created.thread.id, model: modelId('fixture', 'model-a'), input: [{ type: 'text', text: 'hold this input' }] });
  assert.ok(agentId('zcode', 'turn', sent.turn.id).length <= 200);
  const items = f.notifications.filter(notification => notification.params.item?.id);
  assert.ok(items.length);
  assert.ok(items.every(notification => agentId('zcode', 'item', notification.params.item.id).length <= 200));
  const models = await f.connection.call('model/list');
  assert.ok(models.data.every(model => agentId('zcode', 'model', model.model).length <= 200));
});
