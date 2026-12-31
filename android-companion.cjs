const fs = require('node:fs');
const path = require('node:path');
const { defaultFolder, spawnSsh } = require('./shared-schedules.cjs');

const companionFiles = [
  'android/companion/server.cjs', 'android/companion/shared-agent.cjs', 'android/companion/relay.cjs', 'android/companion/remote-codex-android.service',
  'agent-launch.cjs', 'agent-pool.cjs', 'claude-code.cjs', 'diagnostics.cjs', 'mac-tools.cjs', 'model-relay.cjs', 'package.json', 'preferences.cjs', 'shortcut-files.js', 'providers.cjs', 'queues.cjs',
  'remote-agent.cjs', 'scheduler.cjs', 'shared-schedules-host.cjs', 'shared-schedules.cjs', 'sync-state.cjs', 'thread-list.cjs', 'title-icons.js', 'token-usage.cjs', 'transport.cjs', 'workflow-rules.js', 'zcode.cjs', 'zcode-host.mjs', 'zcode-usage.mjs'
];
const command = `/bin/sh -c 'set -eu; umask 077;
  if [ "$(uname -s)" != Linux ] || ! command -v systemctl >/dev/null 2>&1; then
    printf "%s\\n" "{\\"status\\":\\"unsupported\\"}"; exit 0;
  fi
  base="$HOME/.local/share/remote-codex-android"
  mkdir -p "$base"
  exec flock -w 25 "$base/setup.lock" node'`;

function bundledFiles() {
  const files = Object.fromEntries(companionFiles.map(name => [name, fs.readFileSync(path.join(__dirname, name), 'utf8')]));
  const ws = path.dirname(require.resolve('ws/package.json'));
  for (const name of ['index.js', 'package.json', 'LICENSE', ...fs.readdirSync(path.join(ws, 'lib')).filter(name => name.endsWith('.js')).map(name => `lib/${name}`)]) {
    files[`node_modules/ws/${name}`] = fs.readFileSync(path.join(ws, name), 'utf8');
  }
  return files;
}

function invoke(spawn, options, installer, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(options, command);
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Android companion setup timed out.')); }, 65000);
    const fail = error => { clearTimeout(timer); reject(error); };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-4096); });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
    child.on('error', fail);
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') fail(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(stderr.trim() || 'Could not set up the Android companion.'));
      try {
        const result = JSON.parse(stdout.trim().split('\n').at(-1));
        if (!['ready', 'missing', 'installed', 'started', 'unsupported'].includes(result?.status)) throw new Error('Unknown status.');
        resolve(result);
      } catch { reject(new Error('Invalid response from Android companion setup.')); }
    });
    const input = JSON.stringify(JSON.stringify(payload));
    child.stdin.end(`${installer}\nmain(JSON.parse(${input})).catch(error => { console.error(error.message); process.exitCode = 1; });\n`);
  });
}

async function ensureAndroidCompanion(options, sharing, spawn = spawnSsh) {
  const installer = fs.readFileSync(path.join(__dirname, 'android/companion/install.cjs'), 'utf8');
  const checkDatabase = Boolean(sharing?.enabled && sharing.host === options.host && sharing.port === options.port);
  const agents = {};
  for (const id of ['claude', 'zcode']) {
    const choice = options.providerOptions?.[id];
    if (!choice?.enabled) continue;
    agents[id] = true;
    if (choice.executablePath && path.posix.isAbsolute(choice.executablePath)) agents[id + 'Path'] = choice.executablePath;
  }
  const profile = { host: options.host, port: options.port, cwd: options.cwd, checkDatabase, agents,
    folder: checkDatabase ? sharing.folder : defaultFolder };
  const status = await invoke(spawn, options, installer, profile);
  return status.status === 'missing' ? invoke(spawn, options, installer, { ...profile, files: bundledFiles() }) : status;
}

module.exports = { ensureAndroidCompanion, bundledFiles };
