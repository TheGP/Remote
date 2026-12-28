// Standalone stdio entry point for MCP clients outside the desktop app.
const fs = require('node:fs');
const path = require('node:path');

// Also shipped standalone to the SSH host.
async function relay({ socketPath, url, token }) {
  const http = require('node:http');
  const lines = require('node:readline').createInterface({ input: process.stdin, crlfDelay: Infinity });
  let session;
  const disconnected = new AbortController();
  const pending = new Map();
  async function forward(line, signal) {
    if (signal.aborted) return;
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
    const controller = new AbortController();
    if (message.id !== undefined) pending.set(message.id, controller);
    const approval = message.method === 'tools/call' && ['create_shortcut', 'update_shortcut'].includes(message.params?.name);
    const signal = approval ? AbortSignal.any([controller.signal, disconnected.signal]) : controller.signal;
    queue = queue.then(() => forward(line, signal)).catch(() => {
      if (!signal.aborted) process.exit(1);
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
