const http = require('node:http');
const { randomBytes, timingSafeEqual } = require('node:crypto');

const protocols = new Set(['2025-03-26', '2025-06-18', '2025-11-25']);

async function createLocalMcp(name, tools, call) {
  const pending = new Map();
  const shortcuts = tools.some(tool => tool.name === 'create_shortcut');
  const maxBytes = shortcuts ? 2 * 1024 * 1024 : 65536;
  const token = randomBytes(32).toString('hex');
  const server = http.createServer(async (request, response) => {
    const end = (status, data) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(data === undefined ? undefined : JSON.stringify(data)); };
    const authorization = Buffer.from(request.headers.authorization || '');
    const expected = Buffer.from('Bearer ' + token);
    if (request.headers.origin || request.headers.host !== `127.0.0.1:${server.address()?.port}` || authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) return end(403);
    if (request.url !== '/mcp') return end(404);
    if (request.method !== 'POST') { response.setHeader('Allow', 'POST'); return end(405); }
    if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] || '')) return end(415);
    if (request.headers['mcp-protocol-version'] && !protocols.has(request.headers['mcp-protocol-version'])) return end(400);
    let message;
    try {
      const chunks = []; let size = 0;
      for await (const chunk of request) { size += chunk.length; if (size > maxBytes) { end(413); return; } chunks.push(chunk); }
      message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch { return end(400); }
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string' || Array.isArray(message)) return end(400);
    const session = request.headers['mcp-session-id'];
    const key = id => JSON.stringify([session, id]);
    if (message.id === undefined) {
      if (session && message.method === 'notifications/cancelled') pending.get(key(message.params?.requestId))?.abort();
      return end(202);
    }
    const reply = result => end(200, { jsonrpc: '2.0', id: message.id, result });
    if (message.method === 'initialize') {
      if (shortcuts) response.setHeader('Mcp-Session-Id', randomBytes(32).toString('hex'));
      return reply({ protocolVersion: protocols.has(message.params?.protocolVersion) ? message.params.protocolVersion : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name, version: '1.0.0' } });
    }
    if (message.method === 'ping') return reply({});
    if (message.method === 'tools/list') return reply({ tools });
    if (message.method !== 'tools/call') return end(200, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found.' } });
    try {
      const params = message.params;
      if (!tools.some(tool => tool.name === params?.name)) throw new Error('Unknown tool.');
      const controller = new AbortController();
      response.once('close', () => controller.abort());
      const id = session && (params.name === 'create_shortcut' || params.name === 'update_shortcut') && key(message.id);
      if (id) {
        if (pending.has(id)) throw new Error('Shortcut request already pending.');
        pending.set(id, controller);
      }
      try {
        const result = await call(params, controller.signal);
        return reply({ content: [{ type: 'text', text: JSON.stringify(result) }] });
      } finally { if (id) pending.delete(id); }
    } catch (error) { return reply({ isError: true, content: [{ type: 'text', text: error.message }] }); }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { server, url: `http://127.0.0.1:${server.address().port}/mcp`, token };
}

module.exports = { createLocalMcp, protocols };
