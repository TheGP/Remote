const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { MacTools, desk, serve, screenNow, claudeArguments, settings } = require('../mac-tools.cjs');

const box = { x: 50, y: 40, width: 1600, height: 1000 };
const node = (ref, role, name, more = {}) => ({ ref, role, name, press: !['window', 'statictext', 'group'].includes(role), bounds: { x: 100, y: 100, width: 80, height: 30 }, ...more });
const window = (app = 'Mail', more = {}) => ({ window: 1, pid: 7, app, title: 'Draft', bounds: box, program: `/Applications/${app}.app/Contents/MacOS/${app}`, ...more });

/** A Mac with one window of `app`, 1600×1000 points at 50,40, drawn at 1280×800. `then` changes something after each step. */
function mac({ app = 'Mail', nodes = [node('@e1', 'button', 'Send')], answers = [], avoid, windows = [window(app)], refuse = {}, then = () => {}, unloaded = 0, isQuiet = false } = {}) {
  const asked = [], steps = [], opened = [], calls = [];
  const request = async ({ do: what, ...rest }) => {
    calls.push(what === 'look' ? rest.picture === false ? 'elements' : 'look' : what);
    if (what === 'windows') return { ok: true, windows: windows.map(entry => ({ ...entry })) };
    const found = windows.find(entry => entry.window === rest.window && entry.pid === rest.pid);
    if (!found) return tools.refuse('This window is gone.');
    if (what === 'calm') return { ok: true, loaded: unloaded-- <= 0 };
    if (what === 'look') return { ok: true, ...found, items: (found.nodes || nodes).map(entry => ({ ...entry })), map: { width: 1280, height: 800, area: found.bounds }, ...(rest.picture !== false && { picture: Buffer.from('jpeg').toString('base64') }) };
    const { window: number, pid, ...step } = rest;
    if (refuse[step.action]) return tools.refuse(refuse[step.action]);
    steps.push(step); then(step, windows, nodes);
    return { ok: true };
  };
  const tools = new MacTools({ mac: request, ask: isQuiet ? null : async question => { asked.push(question); return answers.shift() ?? false; }, avoid, pause: async () => {}, start: async args => { opened.push(args); } });
  // The real connection turns a refusal of the Mac into the same kind of error.
  tools.refuse = message => { const Refusal = Object.getPrototypeOf(Object.getPrototypeOf(declined)).constructor; throw new Refusal(message); };
  const act = (...list) => tools.call('act', { steps: list });
  return { tools, act, asked, steps, opened, calls, request };
}
let declined;
test.before(async () => {
  const tools = new MacTools({ ask: async () => false });
  declined = await tools.allow('?').catch(error => error);
});

test('a look lists the elements and maps the smaller picture back to the desktop', async () => {
  const f = mac({ nodes: [node('@e1', 'button', 'Archive'), node('@e2', 'textfield', 'Password', { secret: true, value: 'hunter2' })] });
  const [description, picture] = await f.tools.call('look');
  assert.match(description.text, /Mail — Draft, picture 1280×800/);
  assert.match(description.text, /@e1 button “Archive”/);
  assert.doesNotMatch(description.text, /hunter2/);
  assert.equal(picture.type, 'image');
  assert.deepEqual(f.tools.point(640, 400), { x: 850, y: 540 });
  await f.act({ action: 'click', element: 'e1' });
  assert.deepEqual(f.steps, [{ action: 'click', ref: '@e1', button: 'left', count: 1 }]);
  await assert.rejects(f.act({ action: 'click', x: 5000, y: 1 }), /inside the last picture/);
});

test('several steps run in one call with one picture at the end', async () => {
  const f = mac({ app: 'Safari', nodes: [node('@e1', 'textfield', 'Address and search', { focused: true })] });
  await f.tools.call('look');
  f.calls.length = 0;
  const content = await f.act({ action: 'keys', keys: 'cmd+t' }, { action: 'type', text: 'example.com' }, { action: 'keys', keys: 'return' });
  assert.deepEqual(f.steps, [{ action: 'keys', keys: 'cmd+t', times: 1 }, { action: 'type', text: 'example.com' }, { action: 'keys', keys: 'return', times: 1 }]);
  assert.deepEqual([f.calls.filter(call => call === 'look').length, f.calls.filter(call => call === 'elements').length], [1, 2]);
  assert.deepEqual(content.map(part => part.type), ['text', 'image']);
});

test('steps stop at the first problem, and the answer shows what is there now', async () => {
  const f = mac({ nodes: [node('@e1', 'button', 'Archive'), node('@e2', 'button', 'Next')], refuse: { scroll: '“Finder” covers this place.' } });
  await f.tools.call('look');
  const error = await f.act({ action: 'click', element: '@e1' }, { action: 'scroll', direction: 'down' }, { action: 'click', element: '@e2' }).catch(error => error);
  assert.match(error.message, /^1 of 3 steps done\. Step 2 \(scroll\) did not work: “Finder” covers this place/);
  assert.deepEqual(error.content.map(part => part.type), ['text', 'text', 'image']);
  assert.deepEqual(f.steps.map(step => step.ref), ['@e1']);
  for (const steps of [[], Array(13).fill({ action: 'wait' }), [{ action: 'constructor' }], [{}], undefined]) await assert.rejects(f.tools.call('act', { steps }), /Give 1 to 12 steps|needs an action/);
});

test('every step is checked against the window as it is then, not as it was before the first step', async () => {
  const then = (step, windows, nodes) => { nodes[0] = node('@e1', 'button', 'Delete'); };
  const f = mac({ nodes: [node('@e1', 'button', 'More')], then });
  await f.tools.call('look');
  await assert.rejects(f.act({ action: 'click', element: '@e1' }, { action: 'click', element: '@e1' }), /^Error: 1 of 2 steps done\. The person said no/);
  assert.deepEqual([f.asked, f.steps.length], [['Click “Delete” in Mail (Draft)?'], 1]);

  const gone = mac({ nodes: [node('@e1', 'button', 'More'), node('@e2', 'button', 'Next')], then: (step, windows, nodes) => { nodes.pop(); } });
  await gone.tools.call('look');
  await assert.rejects(gone.act({ action: 'click', element: '@e1' }, { action: 'click', element: '@e2' }), /@e2 is not in the window any more/);
});

test('after a no, nothing else happens', async () => {
  const f = mac({ nodes: [node('@e1', 'button', 'Send'), node('@e2', 'button', 'Archive')] });
  await f.tools.call('look');
  const error = await f.act({ action: 'click', element: '@e1' }, { action: 'click', element: '@e2' }).catch(error => error);
  assert.match(error.message, /person said no/);
  assert.deepEqual([f.steps, error.content], [[], undefined]);
});

test('the Mac asks with its own name of the button before anything risky', async () => {
  for (const name of ['Send', 'Delete', 'Jetzt kaufen', 'Löschen', 'Log in', 'Allow', 'Bestellen', 'Post']) {
    const f = mac({ nodes: [node('@e1', 'button', name)] });
    await f.tools.call('look');
    await assert.rejects(f.act({ action: 'click', element: '@e1' }), /person said no/, name);
    assert.deepEqual([f.asked, f.steps], [[`Click “${name}” in Mail (Draft)?`], []]);
  }
  for (const name of ['Archive', 'Sender', 'Next page', 'Bookmarks', 'Postcards', 'Orders of magnitude']) {
    const f = mac({ nodes: [node('@e1', 'button', name)] });
    await f.tools.call('look'); await f.act({ action: 'click', element: '@e1' });
    assert.deepEqual([f.asked.length, f.steps.length], [0, 1], name);
  }
  const f = mac({ answers: [true] });
  await f.tools.call('look'); await f.act({ action: 'click', element: '@e1' });
  assert.equal(f.steps[0].action, 'click');
});

test('an order from the open Mac screen is the permission, but passwords stay off limits', async () => {
  const f = mac({ app: 'System Settings', isQuiet: true, nodes: [node('@e1', 'button', 'Delete'), node('@e2', 'textfield', 'Password', { secret: true }), node('@e3', 'textfield', 'Name', { focused: true })] });
  await f.tools.call('look');
  await f.act({ action: 'click', element: '@e1' }, { action: 'type', text: 'Dana' }, { action: 'keys', keys: 'return' });
  assert.deepEqual([f.steps.map(step => step.action), f.asked], [['click', 'type', 'keys'], []]);
  await assert.rejects(f.act({ action: 'type', element: '@e2', text: 'hunter2' }), /password field/);
  assert.equal(f.steps.length, 3);
});

test('a link without a name of its own is called what is inside it', async () => {
  const inner = { x: 110, y: 105, width: 40, height: 20 };
  const f = mac({ app: 'Safari', nodes: [node('@e1', 'link', ''), node('@e2', 'statictext', 'Delete account', { bounds: inner }), node('@e3', 'button', '', { bounds: { x: 400, y: 100, width: 30, height: 30 } }), node('@e4', 'statictext', 'Welcome', { bounds: { x: 500, y: 100, width: 90, height: 30 } })] });
  const [{ text }] = await f.tools.call('look');
  assert.match(text, /@e1 link “Delete account”/);
  assert.doesNotMatch(text, /@e2/, 'the text on a button is not listed twice');
  assert.match(text, /@e4 statictext “Welcome”/);
  await assert.rejects(f.act({ action: 'click', element: '@e1' }), /said no/);
  await assert.rejects(f.act({ action: 'click', element: '@e3' }), /said no/);
  assert.deepEqual(f.asked, ['Click “Delete account” in Safari (Draft)?', 'Click a spot without a name in Safari (Draft)?']);
});

test('a point is checked against the element below it, and an unknown point needs an answer', async () => {
  const f = mac();
  await f.tools.call('look');
  await assert.rejects(f.act({ action: 'click', x: 72, y: 60 }), /person said no/);
  await assert.rejects(f.act({ action: 'click', x: 900, y: 700 }), /person said no/);
  assert.deepEqual(f.asked, ['Click “Send” in Mail (Draft)?', 'Click a spot without a name in Mail (Draft)?']);
  assert.equal(f.steps.length, 0);
});

test('a point still belongs to the last picture while later steps only read the elements', async () => {
  const f = mac({ nodes: [node('@e1', 'button', 'Archive')] });
  await f.tools.call('look');
  await f.act({ action: 'scroll', direction: 'down' }, { action: 'click', x: 72, y: 60 });
  assert.deepEqual(f.steps[1], { action: 'click', x: 140, y: 115, button: 'left', count: 1 });

  // The picture can also have come along with the order.
  const early = mac({ nodes: [node('@e1', 'button', 'Archive')] });
  await early.act({ action: 'click', x: 72, y: 60 });
  assert.deepEqual(early.steps, [f.steps[1]]);
  await assert.rejects(early.act({ action: 'click', x: 1281, y: 60 }), /inside the last picture/);
});

test('after a yes nothing happens if the window changed in the meantime', async () => {
  const nodes = [node('@e1', 'button', 'Send')], f = mac({ nodes });
  f.tools.ask = async () => { nodes[0] = node('@e1', 'button', 'Send', { bounds: { x: 100, y: 400, width: 80, height: 30 } }); return true; };
  await f.tools.call('look');
  await assert.rejects(f.act({ action: 'click', element: '@e1' }), /changed in the meantime/);
  assert.equal(f.steps.length, 0);
});

test('a click into a big text field needs no question, but an empty spot does', async () => {
  const f = mac({ app: 'TextEdit', nodes: [node('@e1', 'window', 'Untitled', { bounds: box }), node('@e2', 'textarea', '', { bounds: { x: 50, y: 140, width: 1600, height: 700 } }),
    node('@e3', 'rulermarker', '', { bounds: { x: 845, y: 535, width: 10, height: 10 } })] });
  await f.tools.call('look');
  await f.act({ action: 'click', x: 640, y: 400 });
  assert.equal(f.asked.length, 0);
  await assert.rejects(f.act({ action: 'click', x: 640, y: 780 }), /said no/);
  assert.equal(f.asked.length, 1);
});

test('a click that closes the last window still counts as done', async () => {
  const f = mac({ app: 'TextEdit', nodes: [node('@e1', 'close', '')], then: (step, windows) => { windows.length = 0; } });
  await f.tools.call('look');
  const [{ text }] = await f.act({ action: 'click', element: '@e1' });
  assert.match(text, /This worked\. There is no window to show/);
  await assert.rejects(f.act({ action: 'click', element: '@e1' }), /No window is open/);
});

test('a window that closes while it is read does not turn a done step into a failure', async () => {
  let gone = 0;
  const f = mac({ app: 'TextEdit', nodes: [node('@e1', 'button', 'Copy')] }), look = f.tools.mac;
  await f.tools.call('look');
  f.tools.mac = request => request.do === 'look' && gone++ < 2 ? f.tools.refuse('This window is gone.') : look(request);
  assert.match((await f.act({ action: 'click', element: '@e1' }))[0].text, /^TextEdit/);
  gone = -Infinity; f.tools.mac = request => request.do === 'look' ? f.tools.refuse('This window is gone.') : look(request);
  f.tools.view ??= await f.tools.glance().catch(() => null);
  assert.equal(f.steps.length, 1);
});

test('a window that comes to the front is shown, and a window that was always there is not', async () => {
  const dialog = window('Preview', { window: 5, pid: 9, title: 'New', nodes: [node('@e9', 'button', 'Fine')] }), floating = window('Clock', { window: 3, pid: 4 });
  const f = mac({ nodes: [node('@e1', 'button', 'Archive')], windows: [floating, window()], then: (step, windows) => { if (step.ref === '@e1' && f.steps.length === 2) windows.unshift(dialog); } });
  assert.match((await f.tools.call('look', { app: 'mail' }))[0].text, /^Mail/);
  assert.match((await f.act({ action: 'click', element: '@e1' }))[0].text, /^Mail/);
  assert.match((await f.act({ action: 'click', element: '@e1' }))[0].text, /^Preview — New/);
});

test('nothing happens while macOS asks for a password, and the AI is told to stop', async () => {
  let password = false;
  const f = mac({ nodes: [node('@e1', 'button', 'Continue'), node('@e2', 'button', 'Next')], isQuiet: true, then: () => { password = true; } }), request = f.tools.mac;
  f.tools.mac = async message => ({ ...await request(message), ...(message.do === 'windows' && { password }) });
  await f.tools.call('look');
  const stopped = await f.act({ action: 'click', element: '@e1' }, { action: 'click', element: '@e2' }).catch(error => error);
  assert.match(stopped.message, /^1 of 2 steps done\. macOS shows a window .*Stop now: use no more tools/);
  assert.equal(stopped.content, undefined, 'there is no picture that invites another step');
  assert.deepEqual(f.steps.map(step => step.ref), ['@e1']);
  for (const call of [() => f.tools.call('look'), () => f.act({ action: 'type', text: 'x' }), () => f.act({ action: 'open', app: 'Safari' }), () => f.act({ action: 'wait', seconds: 30 })]) await assert.rejects(call(), /only the person can answer/);
  assert.deepEqual([f.steps.length, f.opened.length], [1, 0]);
  password = false;
  assert.match((await f.tools.call('look'))[0].text, /^Mail/);
});

test('a page that still loads gets more time', async () => {
  const f = mac({ app: 'Safari', nodes: [node('@e1', 'link', 'News')], unloaded: 2 });
  await f.tools.call('look'); await f.act({ action: 'click', element: '@e1' });
  assert.equal(f.calls.filter(call => call === 'calm').length, 3);
});

test('the round buttons of a window have names', async () => {
  const f = mac({ app: 'TextEdit', nodes: [node('@e1', 'window', 'Untitled', { bounds: box }), node('@e12', 'close', ''), node('@e13', 'fullscreen', 'this button also has an action to zoom the window'), node('@e14', 'minimise', '')] });
  const [{ text }] = await f.tools.call('look');
  assert.match(text, /@e12 close “close this window”/);
  assert.match(text, /@e14 minimise “minimise this window”/);
  assert.match(text, /@e13 fullscreen “full screen”/);
  await f.act({ action: 'click', element: '@e12' });
  assert.equal(f.asked.length, 0);
});

test('a long list keeps the buttons and says how much is missing', async () => {
  const place = index => ({ bounds: { x: 100, y: index * 40, width: 80, height: 30 } });
  const f = mac({ nodes: [...Array(150).keys()].map(index => node('@t' + index, 'statictext', 'Text ' + index, place(index))).concat([...Array(20).keys()].map(index => node('@b' + index, 'button', 'Button ' + index, place(200 + index)))) });
  const lines = (await f.tools.call('look'))[0].text.split('\n');
  assert.equal(lines.filter(line => line.startsWith('@b')).length, 20);
  assert.equal(lines.filter(line => line.startsWith('@t')).length, 120);
  assert.match(lines.join('\n'), /… 30 more/);
  assert.match((await f.tools.call('look', { find: 'text 149' }))[0].text, /@t149/);
});

test('Return, deleting and sending keys ask, except where they only move on', async () => {
  const run = async (keys, nodes, app) => { const f = mac({ nodes, app }); await f.tools.call('look'); await f.act({ action: 'keys', keys }).catch(() => {}); return f.asked.length; };
  const message = [node('@e1', 'textarea', 'Message', { focused: true })], address = [node('@e1', 'textfield', 'Address and search bar', { focused: true })];
  assert.deepEqual([await run('return', message), await run('cmd+return', address, 'Safari'), await run('Cmd + Shift + D', message), await run('cmd+backspace', message), await run('delete', [])], [1, 1, 1, 1, 1]);
  assert.deepEqual([await run('return', address, 'Safari'), await run('backspace', message), await run('cmd+t', message), await run('return', message, 'TextEdit')], [0, 0, 0, 0]);
  const f = mac({ nodes: message });
  await f.tools.call('look');
  await assert.rejects(f.act({ action: 'type', text: 'Hello\n' }), /person said no/);
  await f.act({ action: 'type', text: 'Hello' }, { action: 'keys', keys: 'shift+right', times: 18 });
  assert.deepEqual(f.steps, [{ action: 'type', text: 'Hello' }, { action: 'keys', keys: 'shift+right', times: 18 }]);
  await assert.rejects(f.act({ action: 'keys', keys: 'rm -rf' }), /Write a key/);
});

test('everything in system settings and terminals needs an answer', async () => {
  for (const app of ['System Settings', 'Terminal', 'Passwords']) {
    const f = mac({ app, nodes: [node('@e1', 'button', 'General')] });
    await f.tools.call('look');
    for (const step of [{ action: 'click', element: '@e1' }, { action: 'type', text: 'ls' }, { action: 'keys', keys: 'tab' }]) await assert.rejects(f.act(step), /person said no/);
    assert.deepEqual([f.asked.length, f.steps.length], [3, 0], app);
  }
});

test('passwords are never typed', async () => {
  const f = mac({ nodes: [node('@e1', 'textfield', 'Password', { secret: true, focused: true })] });
  await f.tools.call('look');
  await assert.rejects(f.act({ action: 'type', text: 'secret' }), /password field/);
  await assert.rejects(f.act({ action: 'type', text: 'secret', element: '@e1' }), /password field/);
  assert.equal(f.steps.length, 0);
});

test('a field is chosen before typing, unless it has the cursor already', async () => {
  const f = mac({ nodes: [node('@e1', 'textfield', 'Subject'), node('@e2', 'textarea', 'Message', { focused: true })] });
  await f.tools.call('look');
  await f.act({ action: 'type', element: '@e1', text: 'Hi', replace: true }, { action: 'type', element: '@e2', text: 'Hello' });
  assert.deepEqual(f.steps, [{ action: 'focus', ref: '@e1' }, { action: 'type', text: 'Hi', replace: true }, { action: 'type', text: 'Hello' }]);
});

test('a passage of a text field can be selected, but not anything else', async () => {
  const f = mac({ app: 'TextEdit', nodes: [node('@e1', 'textarea', '', { value: 'One. Two.', focused: true }), node('@e2', 'button', 'Bold'), node('@e3', 'textfield', 'Password', { secret: true })] });
  await f.tools.call('look');
  await f.act({ action: 'select', text: 'One.' }, { action: 'keys', keys: 'cmd+i' });
  assert.deepEqual(f.steps, [{ action: 'select', ref: '@e1', text: 'One.' }, { action: 'keys', keys: 'cmd+i', times: 1 }]);
  for (const element of ['@e2', '@e3']) await assert.rejects(f.act({ action: 'select', element, text: 'x' }), /only be selected in a text field/);
  assert.equal(f.steps.length, 2);
});

test('windows of avoided and unknown programs do not exist for the AI', async () => {
  const windows = [window('Chromium', { window: 1, pid: 1, program: '/Users/x/.runner-browser/chromium-1/Chromium.app/Contents/MacOS/Chromium' }), window('Safari', { window: 2, pid: 2 }), window('Ghost', { window: 3, pid: 3, program: '' })];
  const f = mac({ windows, avoid: ['/.runner-browser/'] });
  await assert.rejects(f.tools.call('look', { app: 'Chromium' }), /No open window of “Chromium”. Open now: Safari\./);
  assert.match((await f.tools.call('look'))[0].text, /^Safari/);
  assert.doesNotMatch((await f.tools.call('look', { app: 'safari' }))[0].text, /Chromium|Ghost/);
});

test('only apps and web addresses can be opened, without a look before', async () => {
  const f = mac({ windows: [window('Mail'), window('Text Edit', { window: 2, pid: 8 })] });
  await f.act({ action: 'open', app: 'Mail' });
  await f.act({ action: 'open', url: 'https://example.com/a b' });
  assert.match((await f.act({ action: 'open', app: 'TextEdit' }))[0].text, /^Text Edit/);
  assert.deepEqual(f.opened, [['-a', 'Mail'], ['https://example.com/a%20b'], ['-a', 'TextEdit']]);
  for (const input of [{ url: 'file:///etc/passwd' }, { url: 'x' }, { app: '-W' }, { app: '../evil' }, {}]) await assert.rejects(f.act({ action: 'open', ...input }));
  assert.equal(f.opened.length, 3);
});

test('the connection explains a missing app and passes on what the Mac refuses', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-')), file = path.join(folder, 'hand.sock');
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  await assert.rejects(desk(file)({ do: 'windows' }), /“Remote Codex Computer” is not running/);
  const answers = ['{"ok":true,"windows":[]}\n', '{"ok":false,"problem":"This window is gone."}\n', ''], heard = [];
  const server = net.createServer(socket => socket.once('data', data => { heard.push(JSON.parse(data)); socket.end(answers.shift()); }));
  await new Promise(resolve => server.listen(file, resolve));
  t.after(() => server.close());
  assert.deepEqual((await desk(file)({ do: 'windows' })).windows, []);
  await assert.rejects(desk(file)({ do: 'act' }), /This window is gone/);
  await assert.rejects(desk(file)({ do: 'act' }), /unclear whether this step worked/);
  assert.deepEqual(heard.map(request => request.do), ['windows', 'act', 'act']);
});

test('the server asks over MCP, runs one call at a time and fails closed', async () => {
  const talk = async capabilities => {
    const input = new PassThrough(), output = new PassThrough(), messages = [];
    output.on('data', data => { for (const line of String(data).split('\n').filter(Boolean)) { const message = JSON.parse(line); messages.push(message); if (message.method === 'elicitation/create') input.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { action: 'accept', content: {} } }) + '\n'); } });
    const f = mac();
    serve({ input, output, create: ask => new MacTools({ mac: f.request, ask, pause: async () => {} }) });
    const send = (id, method, params) => input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    send(1, 'initialize', { protocolVersion: '2025-06-18', capabilities }); send(2, 'tools/list');
    send(3, 'tools/call', { name: 'look' }); send(4, 'tools/call', { name: 'act', arguments: { steps: [{ action: 'click', element: '@e1' }] } }); send(5, 'tools/call', { name: 'constructor' });
    send(6, 'tools/call', { name: 'act', arguments: { steps: [{ action: 'click', element: '@e77' }] } });
    for (let n = 0; n < 200 && !messages.some(message => message.id === 6); n++) await new Promise(resolve => setTimeout(resolve, 5));
    input.end();
    return { result: id => messages.find(message => message.id === id).result, steps: f.steps };
  };
  const able = await talk({ elicitation: {} });
  assert.deepEqual(able.result(2).tools.map(tool => tool.name), ['look', 'act']);
  assert.equal(able.result(4).isError, undefined);
  assert.equal(able.steps.length, 1);
  assert.equal(able.result(5).isError, true);
  assert.equal(able.result(6).isError, true);
  assert.deepEqual(able.result(6).content.map(part => part.type), ['text', 'text', 'image'], 'a failed step comes with the picture');
  const unable = await talk({});
  assert.equal(unable.result(4).isError, true);
  assert.equal(unable.steps.length, 0);
});

test('the window in front goes along with an order, but an order never waits for a Mac that does not answer', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-screen-')), file = path.join(home, '.config/remote-codex/mac-tools.json');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const f = mac({ windows: [window('Chromium', { program: '/x/.runner-browser/Chromium' }), window('Mail', { window: 2, pid: 8 })] }), given = { home, platform: 'darwin' };
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{"avoid":["/.runner-browser/"]}');
  const [description, picture] = await screenNow({ ...given, mac: f.request });
  assert.match(description.text, /^<mac-screen>\n[^\n]*\nMail — Draft, picture 1280×800\n@e1 button “Send”/);
  assert.deepEqual([picture.type, picture.source.media_type], ['image', 'image/jpeg']);
  const [asking, ...more] = await screenNow({ ...given, mac: async message => ({ ...await f.request(message), password: true }) });
  assert.match(asking.text, /^<mac-screen>\nmacOS shows a window on this Mac that only the person can answer/);
  assert.deepEqual(more, []);
  assert.deepEqual(await screenNow(given), [], 'no app for the tools');
  assert.deepEqual(await screenNow({ ...given, platform: 'linux', mac: f.request }), []);
  assert.deepEqual(await screenNow({ ...given, mac: async () => { throw new Error('broken'); } }), []);
  const began = Date.now();
  assert.deepEqual(await screenNow({ ...given, mac: () => new Promise(resolve => setTimeout(resolve, 3000).unref()) }), []);
  assert.ok(Date.now() - began < 2500);
});

test('Claude Code gets the tools only on a Mac that has the app for them', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-tools-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.deepEqual(claudeArguments({ home, platform: 'darwin' }), []);
  fs.mkdirSync(path.join(home, '.local/share/noca-computer/Remote Codex Computer.app'), { recursive: true });
  assert.deepEqual(claudeArguments({ home, platform: 'linux' }), []);
  const args = claudeArguments({ home, platform: 'darwin', node: '/node', electron: true });
  const server = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers['remote-codex-mac'];
  assert.deepEqual([server.command, path.basename(server.args[0]), server.env], ['/node', 'mac-tools.cjs', { ELECTRON_RUN_AS_NODE: '1' }]);
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'mcp__remote-codex-mac__look,mcp__remote-codex-mac__act');
  const quiet = claudeArguments({ home, platform: 'darwin', asks: false }), started = JSON.parse(quiet[quiet.indexOf('--mcp-config') + 1]).mcpServers['remote-codex-mac'];
  assert.deepEqual([server.args.length, started.args.slice(1)], [1, ['--no-questions']]);
  assert.match(args.at(-1), /The tools ask the person before anything that sends/);
  assert.doesNotMatch(quiet.at(-1), /ask the person before/);
  assert.match(quiet.at(-1), /never send, delete, buy, sign in or change a setting that it does not mention/);
  const file = path.join(home, 'mac-tools.json');
  assert.deepEqual(settings(file), { avoid: [] });
  fs.writeFileSync(file, '{"avoid":["/x/"]}'); assert.deepEqual(settings(file), { avoid: ['/x/'] });
  fs.writeFileSync(file, '{"avoid":"/x/"}'); assert.throws(() => settings(file), /not valid/);
});
