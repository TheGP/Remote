const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { slim, startRelay, relayed, canRelay } = require('../model-relay.cjs');

const picture = data => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } });
const text = value => ({ type: 'text', text: value });
const call = (id, name, input = {}) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: `mcp__remote-codex-mac__${name}`, input }] });
const result = (id, ...content) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] });
const list = name => `${name}, picture 1280×909\n` + '@e1 button “Send”\n'.repeat(40);
const tools = ['look', 'act'].map(name => ({ name: `mcp__remote-codex-mac__${name}` }));
const pictures = body => body.messages.flatMap(message => message.content).flatMap(block => block.type === 'tool_result' ? block.content : [block]).filter(block => block.type === 'image').map(block => block.source.data);

test('only the newest picture of the screen goes to the model', () => {
  const body = { model: 'm', tools, messages: [
    { role: 'user', content: [text('What is in my photo?'), picture('photo')] },
    { role: 'assistant', content: [text('A cat.')] },
    { role: 'user', content: [text('Open Mail'), text('<mac-screen>\nThe window:\nSafari'), picture('screen')] },
    call('1', 'act'), result('1', text(list('Mail')), picture('one'), text('[Image: source: /x/mcp-remote-codex-mac-blob-1.jpg]')),
    call('2', 'look'), { role: 'user', content: [{ type: 'tool_result', tool_use_id: '2', content: [text(list('Mail')), picture('two')], cache_control: { type: 'ephemeral' } }] }
  ] }, before = JSON.stringify(body), small = slim(body);
  assert.deepEqual(pictures(small), ['photo', 'two'], 'a photo from the person stays');
  assert.equal(JSON.stringify(body), before, 'the request itself is not changed');
  assert.deepEqual(small.messages.at(-1).content[0].cache_control, { type: 'ephemeral' });
  assert.ok(small.messages[4].content[0].content[0].text.length > 400, 'the texts of this order stay');
  assert.ok(!JSON.stringify(small).includes('mcp-remote-codex-mac-blob'));
});

test('texts of much older orders are shortened, and pictures of other tools stay', () => {
  const body = { tools, messages: [
    { role: 'user', content: [text('First')] }, call('1', 'look'), result('1', text(list('Mail'))),
    { role: 'user', content: 'Second' }, call('2', 'look'), result('2', text(list('Notes'))),
    { role: 'user', content: [text('Third')] }, call('3', 'look'), result('3', text(list('Safari'))),
    { role: 'assistant', content: [{ type: 'tool_use', id: '4', name: 'Read', input: {} }] }, result('4', picture('file'))
  ] }, small = slim(body), size = index => small.messages[index].content[0].content[0].text.length;
  assert.match(small.messages[2].content[0].content[0].text, /^Mail, picture 1280×909\n\(An older look/);
  assert.ok(size(5) > 400 && size(8) > 400);
  assert.deepEqual(pictures(small), ['file']);
});

test('a tool that is gone now looks like a step of the tool that replaced it', () => {
  const small = slim({ tools, messages: [{ role: 'user', content: 'Go' }, call('1', 'open', { url: 'https://example.com' }), call('2', 'look'), call('3', 'unknown')] });
  assert.deepEqual(small.messages[1].content[0], { type: 'tool_use', id: '1', name: 'mcp__remote-codex-mac__act', input: { steps: [{ action: 'open', url: 'https://example.com' }] } });
  assert.deepEqual(small.messages.slice(2).map(message => message.content[0].name), ['mcp__remote-codex-mac__look', 'mcp__remote-codex-mac__unknown']);
});

test('requests without any of this stay the same', () => {
  for (const body of [{ messages: [{ role: 'user', content: 'Hello' }, { role: 'assistant', content: [text('Hi')] }] }, {}, null, { messages: [{ role: 'user', content: [] }] }]) assert.deepEqual(slim(body), body);
});

test('the relay passes a stream on, adds the real token and refuses everyone else', async t => {
  const seen = [];
  const gateway = http.createServer((request, response) => {
    let body = ''; request.on('data', part => body += part).on('end', () => {
      seen.push({ url: request.url, authorization: request.headers.authorization, length: Number(request.headers['content-length']) === Buffer.byteLength(body), body });
      if (request.url.endsWith('/broken')) { response.destroy(); return; }
      response.writeHead(request.url.includes('busy') ? 429 : 200, { 'content-type': 'text/event-stream', 'retry-after': '3' });
      response.write('data: one\n\n'); setTimeout(() => response.end('data: zwölf\n\n'), 20);
    });
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const relay = await startRelay({ base: `http://127.0.0.1:${gateway.address().port}/api/`, token: 'real', request: ({ agent, ...options }) => http.request(options) });
  t.after(() => { relay.close(); gateway.close(); gateway.closeAllConnections(); });
  const env = relayed({ ANTHROPIC_BASE_URL: 'https://gateway', ANTHROPIC_AUTH_TOKEN: 'real', OTHER: '1' }, relay);
  assert.deepEqual([env.ANTHROPIC_BASE_URL, env.OTHER, JSON.stringify(env).includes('real')], [relay.url, '1', false]);
  const ask = (path, body, key = env.ANTHROPIC_AUTH_TOKEN) => fetch(relay.url + path, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body });
  const answer = await ask('/v1/messages?beta=true', JSON.stringify({ tools, messages: [{ role: 'user', content: 'ä' }, call('1', 'open')] }));
  assert.equal(await answer.text(), 'data: one\n\ndata: zwölf\n\n');
  assert.deepEqual([seen[0].url, seen[0].authorization, seen[0].length], ['/api/v1/messages?beta=true', 'Bearer real', true]);
  assert.match(seen[0].body, /mac__act/);
  const busy = await ask('/v1/messages/busy', 'no json');
  assert.deepEqual([busy.status, busy.headers.get('retry-after'), seen[1].body], [429, '3', 'no json']);
  await busy.text();
  assert.equal((await ask('/v1/messages', '{}', 'wrong')).status, 401);
  assert.equal(seen.length, 2);
  assert.equal((await ask('/v1/broken', '{}')).status, 502);
});

test('a model that just answered and is suddenly unknown is asked again, for the main agent and its helpers alike', async t => {
  const seen = [], plan = [];
  const gateway = http.createServer((request, response) => {
    request.resume().on('end', () => {
      const [status, text] = plan.shift(); seen.push(status);
      response.writeHead(status, { 'content-type': status === 200 ? 'text/event-stream' : 'application/json' }); response.end(text);
    });
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const start = retryDelays => startRelay({ base: `http://127.0.0.1:${gateway.address().port}`, token: 'real', retryDelays, request: ({ agent, ...options }) => http.request(options) });
  const relay = await start([5, 5]), patient = await start([60000]);
  t.after(() => { relay.close(); patient.close(); gateway.close(); gateway.closeAllConnections(); });
  const ask = async (model, ...answers) => {
    plan.splice(0, plan.length, ...answers); seen.length = 0;
    const answer = await fetch(relay.url + '/v1/messages?beta=true', { method: 'POST', headers: { authorization: `Bearer ${relay.key}` }, body: JSON.stringify({ model, messages: [] }) });
    return [answer.status, await answer.text(), seen.length];
  };
  const gone = [404, '{"type":"error"}'], fine = [200, 'data: hello\n\n'], empty = [200, ''];
  // Nobody knows yet whether this name is right.
  assert.deepEqual(await ask('one', gone), [404, gone[1], 1]);
  assert.deepEqual(await ask('one', fine), [200, fine[1], 1]);
  assert.deepEqual(await ask('one', gone, empty, fine), [200, fine[1], 3]);
  assert.deepEqual(await ask('one', gone, gone, gone), [404, gone[1], 3]);
  assert.deepEqual(await ask('two', gone), [404, gone[1], 1]);
  assert.deepEqual(await ask('two', empty, fine), [200, fine[1], 2]);
  // Claude Code repeats these by itself, and other errors would stay.
  for (const status of [400, 401, 429, 500, 529]) assert.deepEqual(await ask('one', [status, 'no']), [status, 'no', 1]);
  // Someone who stops the chat does not leave a request behind.
  const leave = new AbortController(), options = { method: 'POST', headers: { authorization: `Bearer ${patient.key}` }, body: '{"model":"one"}' };
  plan.splice(0, plan.length, empty, fine); seen.length = 0;
  const left = fetch(patient.url + '/v1/messages', { ...options, signal: leave.signal });
  while (!seen.length) await new Promise(resolve => setTimeout(resolve, 5));
  await new Promise(resolve => setTimeout(resolve, 20));
  leave.abort(); await assert.rejects(left);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(seen.length, 1);
});

test('only a private gateway without a proxy gets a relay', () => {
  const env = { ANTHROPIC_BASE_URL: 'https://gateway', ANTHROPIC_AUTH_TOKEN: 'x' };
  assert.equal(canRelay(env), true);
  for (const other of [{}, { ...env, ANTHROPIC_BASE_URL: undefined }, { ...env, ANTHROPIC_AUTH_TOKEN: '' }, { ...env, HTTPS_PROXY: 'http://proxy' }]) assert.equal(canRelay(other), false);
});
