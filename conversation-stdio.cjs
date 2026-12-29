// Standalone stdio entry point for MCP clients outside the desktop app.
const fs = require('node:fs');
const path = require('node:path');

// Also shipped standalone to the SSH host.
async function relay(config) {
  const http = require('node:http');
  const lines = require('node:readline').createInterface({ input: process.stdin, crlfDelay: Infinity });
  const directory = config.tunnelId && require('node:os').homedir() + '/.remote-codex-mcp-' + config.tunnelId;
  let session = directory && require('node:crypto').randomUUID();
  const disconnected = new AbortController();
  const pending = new Map();
  async function forward(line, signal) {
    if (signal.aborted) return;
    let endpoint = config;
    if (directory) {
      const fs = require('node:fs/promises');
      const latest = (await fs.readdir(directory)).filter(name => /^\d+\.json$/.test(name)).sort().at(-1);
      if (!latest) throw new Error();
      endpoint = JSON.parse(await fs.readFile(directory + '/' + latest, 'utf8'));
      if (signal.aborted) return;
    }
    const { socketPath, url, token } = endpoint;
    const request = http.request(url, {
      socketPath, method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
      headers: { ...(session && { 'Mcp-Session-Id': session }), Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
    });
    const response = require('node:events').once(request, 'response');
    request.end(line);
    const [incoming] = await response;
    session = incoming.headers['mcp-session-id'] || session;
    if (incoming.statusCode === 202) { incoming.resume(); return; }
    if (incoming.statusCode !== 200) throw new Error();
    let body = '';
    incoming.setEncoding('utf8');
    for await (const chunk of incoming) body += chunk;
    process.stdout.write(body + '\n');
  }
  let queue = Promise.resolve();
  for await (const line of lines) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.method === 'notifications/cancelled') {
      pending.get(message.params?.requestId)?.abort();
      continue;
    }
    if (directory) {
      if (message.id === undefined) continue;
      // Discovery must work before the desktop tunnel is available.
      let result;
      if (message.method === 'initialize') result = {
        protocolVersion: config.protocols.includes(message.params?.protocolVersion) ? message.params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} }, serverInfo: { name: 'remote_codex_shortcuts', version: '1.0.0' }
      };
      if (message.method === 'tools/list') result = { tools: config.tools };
      if (message.method === 'ping') result = {};
      if (result) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
        continue;
      }
    }
    const controller = new AbortController();
    if (message.id !== undefined) pending.set(message.id, controller);
    const approval = message.method === 'tools/call' && ['create_shortcut', 'update_shortcut'].includes(message.params?.name);
    const signal = approval ? AbortSignal.any([controller.signal, disconnected.signal]) : controller.signal;
    queue = queue.then(() => forward(line, signal)).catch(() => {
      if (signal.aborted) return;
      if (!directory) process.exit(1);
      if (message.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id,
        error: { code: -32000, message: 'Shortcut connection interrupted. Check your shortcuts before retrying.' } }) + '\n');
    }).finally(() => {
      if (pending.get(message.id) === controller) pending.delete(message.id);
    });
  }
  disconnected.abort();
  await queue;
}

async function main() {
  const configPath = process.argv[2] || path.join(__dirname, 'conversation-mcp.json');
  const { url, headers } = JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers.remote_codex_conversations;
  if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(url)) throw new Error('Invalid local endpoint.');
  await relay({ url, token: headers.Authorization.slice('Bearer '.length) });
}

module.exports = { relay };
if (require.main === module) main().catch(() => {
  console.error('Connect Remote Codex and restart this MCP client.');
  process.exit(1);
});
