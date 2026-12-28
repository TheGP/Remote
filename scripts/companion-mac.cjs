// Installs the mobile companion on this Mac or, with --on, on another one, so the phone apps can use the agents running there.
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { bundledFiles } = require('../android-companion.cjs');
const { connectionOptions } = require('../agent-launch.cjs');

const label = 'com.thegp.remotecodex.companion';

function locations(home) {
  const base = path.join(home, '.local/share/remote-codex-android');
  return {
    base, app: path.join(base, 'app'), relay: path.join(base, 'relay'), log: path.join(base, 'companion.log'),
    socket: path.join(base, 'run/control.sock'),
    config: path.join(home, '.config/remote-codex-android/config.json'),
    database: path.join(home, '.local/share/remote-codex/schedule-sync/schedules.sqlite'),
    claude: path.join(home, '.config/remote-codex/claude-code.json'),
    agent: path.join(home, 'Library/LaunchAgents', label + '.plist')
  };
}

const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const xml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function save(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

function findCommand(name, home, searchPath = process.env.PATH || '') {
  const directories = [...searchPath.split(path.delimiter).filter(path.isAbsolute), path.join(home, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const directory of directories) {
    const file = path.join(directory, name);
    try { fs.accessSync(file, fs.constants.X_OK); if (fs.statSync(file).isFile()) return file; } catch {}
  }
  return '';
}

function findCodex(home, searchPath) {
  const codex = findCommand('codex', home, searchPath);
  if (!codex) throw new Error('Install and sign in to Codex on this Mac first, or use Claude Code with --claude.');
  return codex;
}

// Homebrew deletes the folder of a version when it updates Node, but keeps this link current.
function stableNode(node) {
  const [, prefix, formula] = /^(.*)\/Cellar\/([^/]+)\//.exec(node) || [];
  const linked = prefix && path.join(prefix, 'opt', formula, 'bin/node');
  return linked && fs.existsSync(linked) ? linked : node;
}

function launchAgent(files, { node, codex }) {
  const search = [...new Set([path.dirname(node), ...(codex ? [path.dirname(codex)] : []), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':');
  // launchd does not clear the socket that an interrupted companion leaves behind.
  const command = `rm -f ${quote(files.socket)}; ${codex ? `${quote(codex)} app-server daemon start; ` : ''}` +
    `exec ${quote(node)} --no-warnings ${quote(path.join(files.app, 'android/companion/server.cjs'))} ${quote(files.config)} ${quote(files.socket)}`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>-c</string><string>${xml(command)}</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(search)}</string></dict>
  <key>WorkingDirectory</key><string>${xml(files.app)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>${xml(files.log)}</string>
  <key>StandardErrorPath</key><string>${xml(files.log)}</string>
</dict>
</plist>
`;
}

/** Writes everything the companion needs without starting it. */
function prepare({ home = os.homedir(), node = stableNode(process.execPath), codex, claude = false, host, port = 22, workspace = home } = {}) {
  const files = locations(home);
  if (Buffer.byteLength(files.socket) > 103) throw new Error('This home folder path is too long for a macOS socket.');
  const configured = fs.existsSync(files.config);
  const saved = configured ? JSON.parse(fs.readFileSync(files.config, 'utf8')) : {};
  claude ||= saved.claude === true;
  if (saved.codex === false) codex = '';
  else codex ||= claude ? findCommand('codex', home) : findCodex(home);
  const agents = { ...(claude && { claude }), ...(!codex && { codex: false }) };
  const previousMask = process.umask(0o077);
  try {
    fs.mkdirSync(path.dirname(files.socket), { recursive: true, mode: 0o700 });
    const stage = fs.mkdtempSync(path.join(files.base, 'install-'));
    try {
      for (const [name, content] of Object.entries(bundledFiles())) {
        const file = path.join(stage, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
      }
      fs.rmSync(files.app, { recursive: true, force: true });
      fs.renameSync(stage, files.app);
    } finally { fs.rmSync(stage, { recursive: true, force: true }); }

    if (!configured) {
      if (!fs.statSync(workspace, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`The workspace ${workspace} is not a folder.`);
      const options = connectionOptions({ mode: 'ssh', host: host || `${os.userInfo().username}@${os.hostname()}`, port, cwd: path.resolve(workspace), sharedServer: true });
      fs.mkdirSync(path.dirname(files.config), { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.dirname(files.database), { recursive: true, mode: 0o700 });
      fs.writeFileSync(files.config, JSON.stringify({ desktopHost: options.host, desktopPort: options.port, workspace: options.cwd,
        database: files.database, ...(codex && { codexPath: codex }), ...agents, dispatchSchedules: false }, null, 2) + '\n', { flag: 'wx' });
    } else if (Object.entries(agents).some(([name, value]) => saved[name] !== value)) {
      save(files.config, { ...saved, ...agents });
    }
    fs.writeFileSync(files.relay, `#!/bin/sh\nexec ${quote(node)} ${quote(path.join(files.app, 'android/companion/relay.cjs'))} ${quote(files.socket)}\n`, { mode: 0o700 });
    fs.chmodSync(files.relay, 0o700);
    return { files, configured, plist: launchAgent(files, { node, codex }) };
  } finally { process.umask(previousMask); }
}

/** Resolves once the companion has connected to its agents and answered like it would answer a phone. */
function check(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let response = '';
    const finish = (error, value) => { clearTimeout(timer); socket.destroy(); if (error) reject(error); else resolve(value); };
    const timer = setTimeout(() => finish(new Error('The companion did not answer.')), 18000);
    socket.setEncoding('utf8');
    socket.once('error', finish);
    socket.once('end', () => finish(new Error('The companion closed the connection.')));
    socket.once('connect', () => socket.write('{"id":1,"method":"initialize","params":{"protocol":1}}\n'));
    socket.on('data', chunk => {
      response += chunk;
      for (let end; (end = response.indexOf('\n')) >= 0;) {
        const reply = JSON.parse(response.slice(0, end));
        response = response.slice(end + 1);
        if (reply.id === 1) return finish(reply.error ? new Error(reply.error) : null, reply.result);
      }
    });
  });
}

function launchctl(args, { allowFailure = false } = {}) {
  const result = spawnSync('/bin/launchctl', args, { encoding: 'utf8', timeout: 20000 });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure) throw new Error(result.stderr.trim() || `launchctl exited with status ${result.status}.`);
  return result.status === 0;
}

async function install(options) {
  const { files, configured, plist } = prepare(options);
  const domain = `gui/${process.getuid()}`;
  fs.mkdirSync(path.dirname(files.agent), { recursive: true });
  fs.writeFileSync(files.agent, plist, { mode: 0o644 });
  launchctl(['bootout', `${domain}/${label}`], { allowFailure: true });
  for (let attempt = 0; !launchctl(['bootstrap', domain, files.agent], { allowFailure: attempt < 10 }); attempt++) await delay(500);
  let server, problem;
  for (let attempt = 0; attempt < 30 && !server; attempt++) {
    await delay(500);
    try { server = await check(files.socket); } catch (error) { problem = error; }
  }
  if (!server) throw new Error(`The companion did not start. ${problem?.message ?? ''} See ${files.log}.`);
  return { files, configured, server };
}

const gatewayFields = { url: 'ANTHROPIC_BASE_URL', token: 'ANTHROPIC_AUTH_TOKEN', model: 'ANTHROPIC_MODEL' };

/** Claude Code settings for the companion only. The `claude` command in a terminal keeps its own. */
function readGateway(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw new Error(`${file} is not valid JSON.`); }
}
function saveGateway(file, values) {
  const saved = readGateway(file);
  // A token belongs to the address it was entered for.
  if (values.url && values.url !== saved[gatewayFields.url]) delete saved[gatewayFields.token];
  for (const [key, name] of Object.entries(gatewayFields)) if (values[key]) saved[name] = values[key];
  save(file, saved);
  return saved;
}

function askHidden(question, input = process.stdin, output = process.stdout) {
  if (!input.isTTY) throw new Error('Run this in a terminal, where you can type the token.');
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (error) => {
      input.off('data', read); input.setRawMode(false); input.pause(); output.write('\n');
      if (error) reject(error); else resolve(value.trim());
    };
    const read = chunk => {
      // Terminals can mark pasted text with escape codes.
      for (const character of chunk.replace(/\x1b\[20[01]~/g, '')) {
        if (character === '\r' || character === '\n') return finish();
        if (character === '\x03' || character === '\x04') return finish(new Error('Cancelled.'));
        if (character === '\x7f' || character === '\b') value = value.slice(0, -1);
        else if (character >= ' ') value += character;
      }
    };
    output.write(question);
    input.setEncoding('utf8'); input.setRawMode(true); input.on('data', read); input.resume();
  });
}

function installClaude(home, run = spawnSync) {
  if (findCommand('claude', home)) return;
  console.log('Installing the Claude Code command-line tool from https://claude.ai/install.sh');
  const result = run('/bin/bash', ['-c', 'set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash'], { stdio: 'inherit' });
  if (result.status !== 0 || !findCommand('claude', home)) throw new Error('Could not install Claude Code.');
}

/** Sends one short message with the saved settings, without leaving a conversation behind. */
function testClaude(home, run = spawnSync) {
  // Claude Code repeats a refused request for over a minute by default.
  const env = { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_MAX_RETRIES: '1' };
  const saved = readGateway(locations(home).claude);
  for (const name of Object.values(gatewayFields)) if (saved[name]) env[name] = saved[name];
  if (env[gatewayFields.token]) delete env.ANTHROPIC_API_KEY;
  const result = run(findCommand('claude', home), ['-p', 'Reply with exactly: OK', '--output-format', 'json', '--no-session-persistence', '--tools', ''],
    { cwd: home, env, encoding: 'utf8', timeout: 90000, input: '' });
  let reply;
  try { reply = JSON.parse(result.stdout); } catch {}
  if (result.status === 0 && reply && !reply.is_error) return;
  const token = env[gatewayFields.token], detail = String(reply?.result || result.stderr || result.error?.message || 'No reply.').trim().slice(-500);
  throw new Error('Claude Code could not get a reply: ' + (token ? detail.replaceAll(token, '[token]') : detail));
}

async function setUpClaude({ url, model, newToken }, { home = os.homedir(), run, ask = askHidden } = {}) {
  if (url && new URL(url).protocol !== 'https:') throw new Error('Use an https:// address for --claude-url.');
  installClaude(home, run);
  const { claude: file } = locations(home);
  const before = readGateway(file), saved = url || model ? saveGateway(file, { url, model }) : before;
  const address = saved[gatewayFields.url];
  if (address && (newToken || !saved[gatewayFields.token])) {
    const token = await ask(`Token for ${new URL(address).host} (hidden while you type or paste): `);
    if (!token) throw new Error('No token entered.');
    saveGateway(file, { token });
  }
  console.log('Asking Claude Code for a short test reply…');
  try { testClaude(home, run); }
  catch (error) { save(file, before); throw error; }
}

/** Copies this installer to another Mac and runs it there, in this terminal. Nothing else stays there. */
function installOn(target, args, run = spawnSync) {
  const { host, port } = connectionOptions({ mode: 'ssh', host: target, port: args.port, cwd: '/' });
  const ssh = ['-p', String(port), '-o', 'ConnectTimeout=15', host];
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-codex-companion-'));
  try {
    const own = Object.fromEntries(['android-companion.cjs', 'scripts/companion-mac.cjs'].map(name => [name, fs.readFileSync(path.join(__dirname, '..', name), 'utf8')]));
    for (const [name, content] of Object.entries({ ...bundledFiles(), ...own })) {
      fs.mkdirSync(path.dirname(path.join(stage, name)), { recursive: true });
      fs.writeFileSync(path.join(stage, name), content);
    }
    const archive = run('/usr/bin/tar', ['-cf', '-', '-C', stage, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' }, maxBuffer: 64 * 1024 * 1024 });
    if (archive.status !== 0) throw new Error('Could not pack the companion.');
    const upload = run('/usr/bin/ssh', ['-T', ...ssh, `exec /bin/sh -c 'set -eu; umask 077; dir=$(mktemp -d "\${TMPDIR:-/tmp}/remote-codex.XXXXXX"); tar -xf - -C "$dir"; printf "%s\\n" "$dir"'`],
      { input: archive.stdout, stdio: ['pipe', 'pipe', 'inherit'] });
    const folder = String(upload.stdout || '').trim().split('\n').at(-1);
    if (upload.status !== 0 || !/^\/[\w./+-]+\/remote-codex\.\w+$/.test(folder)) throw new Error(`Could not copy the companion to ${host}.`);
    const options = ['--host', host, '--port', String(port), ...['workspace', 'claude-url', 'claude-model'].flatMap(name => args[name] ? ['--' + name, args[name]] : []), ...['claude', 'claude-token', 'uninstall'].filter(name => args[name]).map(name => '--' + name)];
    // A login shell finds Node wherever that Mac installed it.
    const command = `cd ${quote(folder)} && { command -v node >/dev/null || { echo "Install Node.js 24 or newer on that Mac first." >&2; exit 1; }; } && node --no-warnings scripts/companion-mac.cjs ${options.map(quote).join(' ')}`;
    const script = `"\${SHELL:-/bin/zsh}" -lc ${quote(command)}; status=$?; rm -rf ${quote(folder)}; exit $status`;
    return run('/usr/bin/ssh', ['-t', ...ssh, `exec /bin/sh -c ${quote(script)}`], { stdio: 'inherit' }).status ?? 1;
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

function uninstall(home = os.homedir()) {
  const files = locations(home);
  launchctl(['bootout', `gui/${process.getuid()}/${label}`], { allowFailure: true });
  for (const file of [files.agent, files.relay, files.app, path.dirname(files.socket), files.log]) fs.rmSync(file, { recursive: true, force: true });
  return files;
}

async function main() {
  if (process.platform !== 'darwin') throw new Error('This installer is for macOS. Linux servers are set up by the desktop app.');
  const text = { type: 'string' }, flag = { type: 'boolean' };
  const { values } = parseArgs({ options: { on: text, host: text, port: text, workspace: text, claude: flag, 'claude-url': text, 'claude-model': text, 'claude-token': flag, uninstall: flag } });
  if (values['claude-url'] || values['claude-model'] || values['claude-token']) values.claude = true;
  if (values.on) { process.exitCode = installOn(values.on, values); return; }
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('The companion needs Node.js 24 or newer.');
  if (values.uninstall) {
    const files = uninstall();
    console.log(`Removed the companion. Its configuration is still in ${files.config}.`);
    return;
  }
  if (values.claude) await setUpClaude({ url: values['claude-url'], model: values['claude-model'], newToken: values['claude-token'] });
  const { files, configured, server } = await install({ claude: values.claude, host: values.host, port: values.port ? Number(values.port) : undefined, workspace: values.workspace });
  const problem = server.agents.find(agent => agent.enabled && agent.error);
  if (problem) throw new Error(`The companion is running, but ${problem.name} is not connected: ${problem.error}`);
  console.log(`The companion is running and connected to ${server.agents.filter(agent => agent.connected).map(agent => agent.name).join(' and ')} in ${server.cwd}.`);
  if (configured) console.log(`It kept the existing configuration in ${files.config}.`);
  const [user, host] = values.host?.includes('@') ? values.host.split('@') : [os.userInfo().username, os.hostname()];
  console.log(`In the phone app, add this Mac with the host ${host} and the username ${user}.`);
  console.log('Turn on Remote Login in System Settings > General > Sharing if it is off.');
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });

module.exports = { prepare, launchAgent, locations, check, findCodex, stableNode, askHidden, setUpClaude, installOn };
