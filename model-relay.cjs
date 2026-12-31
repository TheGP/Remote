const http = require('node:http');
const https = require('node:https');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { serverName, screenMark, actions } = require('./mac-tools.cjs');

// A chat keeps every picture of the Mac's screen, and Claude Code sends all of them again with every step. With 30 of them an answer
// takes more than twice as long. Only the newest one shows how the screen looks now, so the others stay here.
const prefix = `mcp__${serverName}__`, old = '(An older look at the screen. It is out of date.)';
const blocks = message => Array.isArray(message.content) ? message.content : [];
const isScreen = block => block.type === 'text' && block.text?.startsWith(screenMark);
const isPictureNote = block => block.type === 'text' && /^\[Image: source: [^\]]*mcp-remote-codex-mac-blob[^\]]*\]$/.test(block.text?.trim() || '');
const firstLines = (text, count) => text.split('\n').slice(0, count).join('\n');

/** Changes only what comes from the Mac tools. Everything that the person wrote or attached stays as it is. */
function slim(body) {
  if (!Array.isArray(body?.messages)) return body;
  const known = new Set((body.tools || []).map(tool => tool.name)), mine = new Set();
  // The Mac's looks, from first to last: where they are, and to which order they belong.
  let order = 0; const looks = [];
  const messages = body.messages.map(message => {
    const content = blocks(message);
    if (message.role === 'user' && content.some(block => block.type === 'text' && !/^(?:\[Image: source: |<system-reminder>)/.test(block.text || '')) || typeof message.content === 'string' && message.role === 'user') order++;
    if (!content.length) return message;
    const changed = content.filter(block => !isPictureNote(block)).map(block => {
      if (block.type === 'tool_use' && block.name?.startsWith(prefix)) {
        mine.add(block.id);
        // Tools that had another name before would only teach the AI to call what is no longer there.
        const action = block.name.slice(prefix.length);
        if (known.size && !known.has(block.name) && known.has(prefix + 'act') && actions.includes(action)) return { ...block, name: prefix + 'act', input: { steps: [{ action, ...block.input }] } };
      }
      return block;
    });
    let screen = false;
    const next = { ...message, content: changed.map(block => {
      if (isScreen(block)) { screen = true; const copy = { ...block }; looks.push({ order, text: copy }); return copy; }
      if (block.type === 'image' && screen) { const copy = { ...block }; looks.push({ order, picture: copy }); return copy; }
      if (block.type !== 'tool_result' || !mine.has(block.tool_use_id) || !Array.isArray(block.content)) return block;
      return { ...block, content: block.content.filter(part => !isPictureNote(part)).map(part => { const copy = { ...part }; if (part.type === 'image') looks.push({ order, picture: copy }); if (part.type === 'text') looks.push({ order, text: copy }); return copy; }) };
    }) };
    // A message or a result without any content would be refused.
    return next.content.length ? next : { ...next, content: [{ type: 'text', text: old }] };
  });
  const newest = looks.filter(look => look.picture).at(-1);
  for (const { picture, text, order: at } of looks) {
    if (picture && picture !== newest.picture) replace(picture);
    // The person may still ask about the order before this one, so its texts stay.
    if (text && at < order - 1 && text.text.length > 400) text.text = firstLines(text.text, isScreen(text) ? 3 : 1) + '\n' + old;
  }
  return { ...body, messages };
}
function replace(picture) {
  const cache = picture.cache_control;
  for (const key of Object.keys(picture)) delete picture[key];
  Object.assign(picture, { type: 'text', text: '(older picture)' }, cache && { cache_control: cache });
}

// Claude Code itself repeats requests that a busy gateway refuses. It gives up at once when the gateway says for a moment that it does not know
// the model or sends an empty answer, and an agent that works in the background is lost then. So those are asked again here.
const retryDelaysMs = [1000, 3000, 8000, 20000];

/** Passes Claude Code's requests on to the gateway. It only listens on this computer, and only for the key that this Claude Code got. */
async function startRelay({ base, token, apiKey, request = https.request, retryDelays = retryDelaysMs }) {
  const key = randomBytes(32).toString('hex'), target = new URL(base), folder = target.pathname.replace(/\/$/, '');
  // Every order starts a new Claude Code. The open connection saves it the greeting with the gateway.
  const agent = new https.Agent({ keepAlive: true });
  // Models that answered before. A wrong name fails at once.
  const known = new Set();
  const isKey = value => { const given = Buffer.from(String(value || '').replace(/^Bearer /i, '')), wanted = Buffer.from(key); return given.length === wanted.length && timingSafeEqual(given, wanted); };
  const server = http.createServer(async (incoming, outgoing) => {
    if (!isKey(incoming.headers.authorization) && !isKey(incoming.headers['x-api-key'])) { outgoing.writeHead(401).end(); return; }
    let sent = null, stopWaiting = () => {};
    outgoing.on('close', () => { if (!outgoing.writableFinished) sent?.destroy(); stopWaiting(); });
    try {
      const parts = [];
      for await (const part of incoming) parts.push(part);
      let data = Buffer.concat(parts), model;
      if (incoming.method === 'POST' && /^\/v1\/messages(?:[/?]|$)/.test(incoming.url)) {
        try { const body = JSON.parse(data); model = body?.model; data = Buffer.from(JSON.stringify(slim(body))); } catch { /* An unknown request goes on as it came. */ }
      }
      const { host, connection, authorization, 'x-api-key': given, 'content-length': length, 'transfer-encoding': encoding, ...headers } = incoming.headers;
      const asksModel = incoming.method === 'POST' && /^\/v1\/messages(?:\?|$)/.test(incoming.url) && typeof model === 'string';
      // The gateway's answer, as soon as its first part is there or it ended without one.
      const ask = () => new Promise((resolve, reject) => {
        sent = request({ agent, protocol: target.protocol, hostname: target.hostname, port: target.port || undefined, method: incoming.method, path: folder + incoming.url,
          headers: { ...headers, 'content-length': data.length, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(apiKey ? { 'x-api-key': apiKey } : {}) } });
        sent.on('error', reject);
        sent.on('response', answer => { answer.once('error', reject); if (asksModel) answer.once('readable', () => resolve(answer)); else resolve(answer); });
        sent.end(data);
      });
      let answer;
      for (let tries = 0; ; tries++) {
        try { answer = await ask(); }
        catch { outgoing.writeHead(502, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"api_error","message":"The gateway could not be reached."}}'); return; }
        const isEmpty = answer.statusCode === 200 && !answer.readableLength;
        if (!asksModel || tries >= retryDelays.length || !isEmpty && !(answer.statusCode === 404 && known.has(model))) break;
        answer.resume();
        await new Promise(resolve => { const timer = setTimeout(resolve, retryDelays[tries]); stopWaiting = () => { clearTimeout(timer); resolve(); }; });
        if (outgoing.destroyed) return;
      }
      if (asksModel && answer.statusCode === 200 && answer.readableLength) known.add(model);
      const { connection: one, 'keep-alive': two, 'transfer-encoding': three, ...rest } = answer.headers;
      outgoing.writeHead(answer.statusCode, rest);
      answer.on('error', () => outgoing.destroy());
      answer.pipe(outgoing);
    } catch { outgoing.destroy(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  server.unref();
  return { url: `http://127.0.0.1:${server.address().port}`, key, close: () => { server.close(); server.closeAllConnections(); agent.destroy(); } };
}

/** What Claude Code gets instead of the gateway itself. Without a gateway, or behind a proxy, nothing changes. */
function relayed(env, relay) {
  return { ...env, ANTHROPIC_BASE_URL: relay.url, ...(env.ANTHROPIC_AUTH_TOKEN && { ANTHROPIC_AUTH_TOKEN: relay.key }), ...(env.ANTHROPIC_API_KEY && { ANTHROPIC_API_KEY: relay.key }) };
}
const canRelay = env => Boolean(env.ANTHROPIC_BASE_URL?.startsWith('https:') && (env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY)) && !['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'].some(name => env[name]);

module.exports = { slim, startRelay, relayed, canRelay };
