const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { prepare, check, findCodex, stableNode, installOn } = require('../scripts/companion-mac.cjs');

const posix = { skip: process.platform === 'win32' && 'needs POSIX sockets' };

function home(t) {
  // A Unix socket path is limited to 103 bytes on macOS, so the usual temporary folder is too deep.
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/rc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const codex = path.join(dir, "bin o'k", 'codex');
  fs.mkdirSync(path.dirname(codex));
  fs.writeFileSync(codex, '#!/bin/sh\n', { mode: 0o755 });
  return { dir, codex };
}

test('Mac setup writes a private, complete companion and keeps an edited configuration', posix, t => {
  const { dir, codex } = home(t);
  const first = prepare({ home: dir, codex, host: 'me@studio.local', port: 2222, workspace: dir });
  assert.equal(first.configured, false);
  const config = JSON.parse(fs.readFileSync(first.files.config, 'utf8'));
  assert.deepEqual([config.desktopHost, config.desktopPort, config.workspace, config.codexPath, config.dispatchSchedules], ['me@studio.local', 2222, dir, codex, false]);
  for (const file of [first.files.base, first.files.config, path.dirname(first.files.socket), first.files.relay]) assert.equal(fs.statSync(file).mode & 0o077, 0, file);

  fs.writeFileSync(first.files.config, JSON.stringify({ ...config, workspace: '/changed' }));
  fs.writeFileSync(path.join(first.files.app, 'stale.cjs'), '');
  const second = prepare({ home: dir, codex, host: 'other@host' });
  assert.equal(second.configured, true);
  assert.equal(JSON.parse(fs.readFileSync(first.files.config, 'utf8')).workspace, '/changed');
  assert.equal(fs.existsSync(path.join(first.files.app, 'stale.cjs')), false);
  assert.deepEqual(fs.readdirSync(first.files.base).filter(name => name.startsWith('install-')), []);
});

test('Mac setup installs every module the companion loads', posix, t => {
  const { dir, codex } = home(t);
  const { files } = prepare({ home: dir, codex, host: 'me@studio.local', workspace: dir });
  const result = spawnSync(process.execPath, ['--no-warnings', '-e', `require(${JSON.stringify(path.join(files.app, 'android/companion/server.cjs'))})`], { encoding: 'utf8', cwd: '/' });
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
});

test('the Mac relay reaches the companion without Node on PATH', posix, async t => {
  const { dir, codex } = home(t);
  const { files } = prepare({ home: dir, codex, host: 'me@studio.local', workspace: dir });
  const { createCompanion, readConfig } = require(path.join(files.app, 'android/companion/server.cjs'));
  class Agent extends EventEmitter { async connect() { this.ready = true; } disconnect() { this.ready = false; } }
  const companion = createCompanion(readConfig(files.config, files.socket), () => new Agent());
  await companion.start();
  t.after(() => companion.close());
  assert.equal((await check(files.socket)).machine, 'access:me@studio.local:22');
  const relay = spawn(files.relay, [], { env: { PATH: '/usr/bin:/bin' } });
  relay.stdout.setEncoding('utf8');
  relay.stdin.write('{"id":1,"method":"initialize","params":{"protocol":1}}\n');
  const [line] = await once(relay.stdout, 'data');
  assert.equal(JSON.parse(line).result.cwd, dir);
  relay.stdin.end();
  relay.kill();
});

test('the launch agent starts after an interrupted run and quotes unusual paths', posix, async t => {
  const { dir, codex } = home(t);
  const { files, plist } = prepare({ home: dir, codex, host: 'me@studio.local', workspace: dir });
  if (process.platform === 'darwin') {
    const lint = spawnSync('/usr/bin/plutil', ['-lint', '-'], { input: plist, encoding: 'utf8' });
    assert.equal(lint.status, 0, lint.stdout);
  }
  const command = /<string>-c<\/string><string>([\s\S]*?)<\/string>/.exec(plist)[1].replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&');
  const stale = net.createServer().listen(files.socket);
  await once(stale, 'listening');
  t.after(() => stale.close());
  fs.writeFileSync(codex, `#!/bin/sh\necho "$@" > ${dir}/codex-args\n`, { mode: 0o755 });
  const run = spawnSync('/bin/sh', ['-c', command.replace('exec ', 'exec echo ')], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fs.existsSync(files.socket), false);
  assert.equal(fs.readFileSync(path.join(dir, 'codex-args'), 'utf8').trim(), 'app-server daemon start');
  assert.match(run.stdout, /--no-warnings .*server\.cjs .*config\.json .*control\.sock/);
});

test('Mac setup refuses a home path that cannot hold a socket and explains a missing Codex', posix, t => {
  const { dir, codex } = home(t);
  const deep = path.join(dir, 'x'.repeat(60));
  assert.throws(() => prepare({ home: deep, codex }), /too long/);
  assert.equal(fs.existsSync(deep), false);
  if (!['/opt/homebrew/bin/codex', '/usr/local/bin/codex'].some(file => fs.existsSync(file))) assert.throws(() => findCodex(dir, ''), /Install and sign in to Codex/);
});

test('Mac setup can use Claude Code without Codex and add it later', posix, t => {
  const { dir, codex } = home(t);
  const first = prepare({ home: dir, codex, host: 'me@studio.local', workspace: dir });
  const edited = { ...JSON.parse(fs.readFileSync(first.files.config, 'utf8')), workspace: '/changed' };
  fs.writeFileSync(first.files.config, JSON.stringify(edited));
  const gateway = path.join(dir, '.config/remote-codex/claude-code.json');
  fs.mkdirSync(path.dirname(gateway), { recursive: true });
  const settings = JSON.stringify({ ANTHROPIC_MODEL: 'custom' });
  fs.writeFileSync(gateway, settings);
  prepare({ home: dir, codex, claude: true });
  assert.equal(fs.readFileSync(gateway, 'utf8'), settings);
  assert.deepEqual(JSON.parse(fs.readFileSync(first.files.config, 'utf8')), { ...edited, claude: true });
  assert.equal(fs.statSync(first.files.config).mode & 0o077, 0);

  fs.writeFileSync(first.files.config, JSON.stringify({ ...edited, codexPath: undefined, codex: false, claude: true }));
  const alone = prepare({ home: dir });
  assert.doesNotMatch(alone.plist, /app-server/);
  assert.match(alone.plist, /exec .*server\.cjs/);
  assert.equal(JSON.parse(fs.readFileSync(first.files.config, 'utf8')).codex, false);
});

test('Mac setup survives a Homebrew update of Node', posix, t => {
  const { dir } = home(t);
  const node = path.join(dir, 'Cellar/node/26.1.0/bin/node'), linked = path.join(dir, 'opt/node/bin/node');
  assert.equal(stableNode(node), node);
  fs.mkdirSync(path.dirname(linked), { recursive: true });
  fs.writeFileSync(linked, '');
  assert.equal(stableNode(node), linked);
  assert.equal(stableNode('/Users/me/.nvm/versions/node/v24/bin/node'), '/Users/me/.nvm/versions/node/v24/bin/node');
});

test('setup for another Mac copies the installer and runs it there', posix, t => {
  const { dir } = home(t), calls = [];
  const run = (command, args, options) => {
    if (command === '/usr/bin/tar') return spawnSync(command, args, options);
    calls.push({ args, options });
    return calls.length === 1 ? { status: 0, stdout: Buffer.from(`Welcome\n${dir}/remote-codex.abc123\n`) } : { status: 0 };
  };
  assert.equal(installOn('me@studio.test', { port: '2200', claude: true, workspace: "a'b" }, run), 0);
  const [upload, install] = calls;
  assert.deepEqual(upload.args.slice(0, 3), ['-T', '-p', '2200']);
  const listed = spawnSync('/usr/bin/tar', ['-tf', '-'], { input: upload.options.input, encoding: 'utf8' }).stdout;
  for (const name of ['scripts/companion-mac.cjs', 'android/companion/shared-agent.cjs', 'zcode-usage.mjs', 'zcode-host.mjs', 'node_modules/ws/index.js']) assert.ok(listed.includes('./' + name), name);
  // Run the generated command here, with a stand-in for the uploaded installer.
  const folder = path.join(dir, 'remote-codex.abc123');
  fs.mkdirSync(path.join(folder, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'scripts/companion-mac.cjs'), 'console.log(JSON.stringify(process.argv.slice(2))); process.exit(3);');
  const result = spawnSync('/bin/sh', ['-c', install.args.at(-1)], { encoding: 'utf8', env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, SHELL: '/bin/sh', HOME: dir } });
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)), ['--host', 'me@studio.test', '--port', '2200', '--workspace', "a'b", '--claude']);
  assert.equal(result.status, 3);
  assert.equal(fs.existsSync(folder), false);
  assert.throws(() => installOn('-oProxyCommand=x', {}, run), /SSH host/);
  assert.throws(() => installOn('me@studio.test', {}, () => ({ status: 255, stdout: '' })), /Could not/);
});

test('Mac setup can run ZCode alone and keeps it on reinstall', posix, t => {
  const { dir } = home(t);
  const { files } = prepare({ home: dir, codex: '', zcode: true, host: 'me@studio.local', workspace: dir });
  const read = () => JSON.parse(fs.readFileSync(files.config, 'utf8'));
  assert.equal(read().zcode, true);
  fs.writeFileSync(files.config, JSON.stringify({ ...read(), codex: false }));
  prepare({ home: dir });
  assert.equal(read().codex, false);
  assert.equal(read().zcode, true);
});
