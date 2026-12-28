const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { spawnSsh } = require('./shared-schedules.cjs');
const { createLocalMcp } = require('./local-mcp.cjs');
const { relay } = require('./conversation-stdio.cjs');

// Keep the private files only for the lifetime of this SSH connection.
function install() {
  const fs = require('node:fs'), os = require('node:os');
  const dir = fs.mkdtempSync(os.homedir() + '/.remote-codex-mcp-');
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  process.on('SIGHUP', () => process.exit());
  process.on('SIGTERM', () => process.exit());
  const input = require('node:readline').createInterface({ input: process.stdin });
  input.once('line', line => {
    const { source, socketPath } = JSON.parse(line);
    process.on('exit', () => fs.rmSync(socketPath, { force: true }));
    const command = process.execPath, args = [dir + '/shortcuts.cjs'], configPath = dir + '/mcp.json';
    fs.writeFileSync(args[0], source, { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { remote_codex_shortcuts: { command, args } } }), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ configPath, command, args }));
  });
  input.on('close', () => process.exit());
}

async function openShortcutTunnel(options, shortcuts, onError = () => {}, spawnProcess) {
  const endpoint = await createLocalMcp('remote_codex_shortcuts', shortcuts.tools, (params, signal) => shortcuts.call(params, signal, options.host));
  const socketPath = '/tmp/remote-codex-' + randomUUID() + '.sock';
  let child, closed = false;
  function close() {
    if (closed) return;
    closed = true;
    endpoint.server.close();
    endpoint.server.closeAllConnections();
    child?.stdin.end();
    if (child?.exitCode === null && child.signalCode === null) {
      const timer = setTimeout(() => child.kill(), 2000);
      timer.unref();
      child.once('close', () => clearTimeout(timer));
    }
  }
  try {
    const command = "exec node -e '" + ('(' + install.toString() + ')()').replaceAll("'", "'\\''") + "'";
    child = spawnSsh(options, command, spawnProcess, ['-o', 'ExitOnForwardFailure=yes', '-R', socketPath + ':127.0.0.1:' + endpoint.server.address().port]);
    const failed = () => { if (!closed) { close(); onError(); } };
    child.once('close', failed);
    child.on('error', failed);
    child.stdin.on('error', failed);
    child.stderr.resume();
    const lines = require('node:readline').createInterface({ input: child.stdout });
    const abort = new AbortController();
    child.once('close', () => abort.abort());
    const ready = once(lines, 'line', { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(12000)]) });
    const config = { socketPath, url: endpoint.url, token: endpoint.token };
    const source = '(' + relay.toString() + ')(' + JSON.stringify(config) + ').catch(() => process.exit(1))';
    child.stdin.write(JSON.stringify({ source, socketPath }) + '\n');
    const [line] = await ready;
    const { configPath, command: node, args } = JSON.parse(line);
    if (closed || typeof configPath !== 'string' || typeof node !== 'string' || !Array.isArray(args) || typeof args[0] !== 'string') throw new Error();
    return { configPath, command: node, args, close };
  } catch {
    if (!closed) { close(); onError(); }
  }
}

module.exports = { openShortcutTunnel };
