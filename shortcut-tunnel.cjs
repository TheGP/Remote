const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { spawnSsh } = require('./shared-schedules.cjs');
const { createLocalMcp, protocols } = require('./local-mcp.cjs');
const { relay } = require('./conversation-stdio.cjs');

// Agents register once, even if the first SSH forward fails. Only the tool schema is public.
function shortcutCommand(tunnelId, tools) {
  const source = '(' + relay.toString() + ')(' + JSON.stringify({ tunnelId, tools, protocols: [...protocols] }) + ').catch(() => process.exit(1))';
  return { command: 'node', args: ['-e', source] };
}

// Keep the private files only for the lifetime of this SSH connection.
function install() {
  const fs = require('node:fs'), os = require('node:os');
  process.on('SIGHUP', () => process.exit());
  process.on('SIGTERM', () => process.exit());
  const input = require('node:readline').createInterface({ input: process.stdin });
  input.once('line', line => {
    const { config, tunnelId, generation } = JSON.parse(line);
    const dir = os.homedir() + '/.remote-codex-mcp-' + tunnelId;
    // Each installer publishes and removes only its own generation.
    const file = dir + '/' + String(generation).padStart(12, '0') + '.json';
    process.on('exit', () => {
      fs.rmSync(config.socketPath, { force: true });
      fs.rmSync(file, { force: true });
      fs.rmSync(file + '.tmp', { force: true });
      try { fs.rmdirSync(dir); } catch { /* Other generations can still be active. */ }
    });
    const publish = () => {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file + '.tmp', JSON.stringify(config), { flag: 'wx', mode: 0o600 });
    };
    try { publish(); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      publish(); // The last old installer removed the empty directory.
    }
    fs.renameSync(file + '.tmp', file);
    console.log('ready');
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
    child.stdin.write(JSON.stringify({ config, tunnelId: options.tunnelId, generation: options.generation }) + '\n');
    const [line] = await ready;
    if (closed || line !== 'ready') throw new Error();
    return { close };
  } catch {
    if (!closed) { close(); onError(); }
  }
}

module.exports = { openShortcutTunnel, shortcutCommand };
