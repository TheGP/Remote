const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { ensureAndroidCompanion } = require('../android-companion.cjs');

const service = 'remote-codex-android.service';

async function fixture(t, onCheck) {
  const home = fs.mkdtempSync('/tmp/rc-companion-');
  const runtime = path.join(home, 'run');
  const socketFolder = path.join(runtime, 'remote-codex-android');
  const options = { host: 'user@test', port: 2222, cwd: home };
  const sharing = { ...options, enabled: true, folder: '~/shared schedules' };
  const live = { protocol: 1, host: options.host, port: options.port, pid: 12345 };
  const database = path.join(home, 'shared schedules/schedules.sqlite');
  const descriptors = path.join(home, 'fd');
  const descriptor = path.join(descriptors, '9');
  const descriptorName = path.join(home, 'descriptor-name');
  fs.mkdirSync(path.dirname(database), { recursive: true });
  fs.writeFileSync(database, '');
  fs.mkdirSync(descriptors);
  const openDatabase = file => {
    fs.rmSync(descriptor, { force: true });
    fs.symlinkSync(fs.realpathSync(file), descriptor);
  };
  openDatabase(database);
  const preload = path.join(home, 'proc-fixture.cjs');
  fs.writeFileSync(preload, `
const fs = require('node:fs');
const proc = '/proc/12345/fd';
const fixture = ${JSON.stringify(descriptors)};
const descriptorName = ${JSON.stringify(descriptorName)};
for (const method of ['readdirSync', 'readlinkSync', 'statSync']) {
  const original = fs[method];
  fs[method] = (file, ...args) => {
    if (typeof file !== 'string' || file !== proc && !file.startsWith(proc + '/')) return original(file, ...args);
    if (method === 'readlinkSync' && fs.existsSync(descriptorName)) return fs.readFileSync(descriptorName, 'utf8');
    return original(fixture + file.slice(proc.length), ...args);
  };
}
`);
  fs.mkdirSync(socketFolder, { recursive: true });
  const server = net.createServer(socket => socket.once('data', data => {
    const request = JSON.parse(data);
    assert.equal(request.method, 'initialize');
    assert.equal(request.params.setupCheck, true);
    const respond = () => socket.end(JSON.stringify({ id: request.id, result: live }) + '\n');
    if (onCheck) onCheck(respond); else respond();
  }));
  await new Promise(resolve => server.listen(path.join(socketFolder, 'control.sock'), resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });

  const bin = path.join(home, 'bin');
  const configFile = path.join(home, '.config/remote-codex-android/config.json');
  const unitFile = path.join(home, '.config/systemd/user', service);
  fs.mkdirSync(bin);
  const executable = (name, script) => fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n' + script, { mode: 0o700 });
  executable('uname', 'echo Linux');
  executable('flock', 'shift 3; exec "$@"');
  executable('codex', 'exit 0');
  executable('loginctl', `case "$1" in
  show-user) if [ -f "$HOME/no-linger" ]; then echo no; else echo yes; fi ;;
  *) test ! -f "$HOME/deny-linger" && rm -f "$HOME/no-linger" ;;
esac`);
  executable('systemctl', `shift
case "$1" in
  show)
    case "$*" in
      *--property=MainPID*) echo 12345; exit 0 ;;
    esac
    unit="$HOME/.config/systemd/user/remote-codex-android.service"
    if [ ! -f "$unit" ]; then printf 'Id=remote-codex-android.service\nLoadState=not-found\n'; exit 1; fi
    if [ -L "$unit" ]; then name="$(basename "$(readlink "$unit")")"; else name="remote-codex-android.service"; fi
    printf 'Id=%s\nLoadState=loaded\n' "$name"
    if [ -f "$HOME/service-enabled" ]; then enablement="$(cat "$HOME/service-enabled")"; else enablement=disabled; fi
    printf 'UnitFileState=%s\n' "$enablement"
    ;;
  is-active) test -f "$HOME/service-active"; exit $? ;;
  is-enabled)
    if [ -f "$HOME/service-enabled" ]; then cat "$HOME/service-enabled"; else echo disabled; exit 1; fi
    if [ -f "$HOME/service-boot-links" ]; then cat "$HOME/service-boot-links"; fi
    ;;
  get-default)
    if [ -f "$HOME/boot-target" ]; then cat "$HOME/boot-target"; else echo default.target; fi
    ;;
  daemon-reload) exit 0 ;;
  disable) rm -f "$HOME/service-enabled" "$HOME/service-boot-links" ;;
  enable)
    if [ -f "$HOME/fail-enable" ]; then rm "$HOME/fail-enable"; echo "Enable interrupted" >&2; exit 1; fi
    echo enabled > "$HOME/service-enabled"
    printf '  %s\n' "$HOME/.config/systemd/user/default.target.wants/remote-codex-android.service" > "$HOME/service-boot-links"
    if [ -f "$HOME/fail-after-enable" ]; then echo "Enable partially failed" >&2; exit 1; fi
    if [ "$2" != "--now" ]; then exit 0; fi
    ;;
  start) if [ -f "$HOME/fail-start" ]; then rm "$HOME/fail-start"; echo "Start interrupted" >&2; exit 1; fi ;;
  stop) rm -f "$HOME/service-active" ;;
  restart) if [ -f "$HOME/fail-restart" ]; then rm "$HOME/fail-restart"; echo "Restart interrupted" >&2; exit 1; fi ;;
  *) exit 1 ;;
esac
case "$1" in
  enable|start|restart) echo "$*" >> "$HOME/service-starts"; touch "$HOME/service-active" ;;
esac`);

  const requests = [];
  const launch = (_, command) => {
    requests.push(command);
    return spawn('/bin/sh', ['-c', command], { env: { ...process.env, HOME: home, XDG_RUNTIME_DIR: runtime,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${preload}`].filter(Boolean).join(' '),
      PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(':') } });
  };
  const setup = () => ensureAndroidCompanion(options, sharing, launch);
  return { home, setup, options, sharing, requests, configFile, unitFile, live, database, openDatabase, descriptorName };
}

test('desktop setup installs a missing Android companion and preserves an existing configuration', { skip: process.platform === 'win32' }, async t => {
  const { home, setup, options, requests, configFile, unitFile, live } = await fixture(t);
  assert.deepEqual(await setup(), { status: 'installed', service, bootEnabled: true, linger: true });
  assert.equal(requests.length, 2);
  const config = JSON.parse(fs.readFileSync(configFile));
  assert.deepEqual(config, { desktopHost: options.host, desktopPort: options.port, workspace: options.cwd,
    database: path.join(home, 'shared schedules/schedules.sqlite'), codexPath: path.join(home, 'bin/codex'), dispatchSchedules: false });
  assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
  const app = path.join(home, '.local/share/remote-codex-android/app');
  assert.ok(fs.existsSync(path.join(app, 'android/companion/relay.cjs')));
  assert.ok(fs.existsSync(path.join(app, 'node_modules/ws/index.js')));
  assert.equal(typeof require(path.join(app, 'agent-pool.cjs')).AgentPool, 'function');
  const unit = fs.readFileSync(unitFile, 'utf8');
  assert.ok(unit.includes(`Environment="PATH=${path.dirname(process.execPath)}:${path.join(home, 'bin')}:`));

  config.workspace = '/existing-workspace';
  fs.writeFileSync(configFile, JSON.stringify(config));
  delete live.pid;
  assert.deepEqual(await setup(), { status: 'ready', service, bootEnabled: true, linger: true });
  assert.equal(requests.length, 3);
  fs.unlinkSync(path.join(home, 'service-active'));
  assert.deepEqual(await setup(), { status: 'started', service, bootEnabled: true, linger: true });
  assert.equal(requests.length, 4);
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile)), config);
  assert.equal(fs.readFileSync(path.join(home, 'service-starts'), 'utf8'),
    'enable --now -- remote-codex-android.service\nstart -- remote-codex-android.service\n');
});

test('desktop setup retries enablement after an interrupted install', { skip: process.platform === 'win32' }, async t => {
  const { home, setup, unitFile } = await fixture(t);
  fs.writeFileSync(path.join(home, 'fail-enable'), '');
  await assert.rejects(setup(), /Enable interrupted/);
  assert.ok(fs.existsSync(unitFile));
  assert.ok(!fs.existsSync(path.join(home, 'service-enabled')));
  assert.deepEqual(await setup(), { status: 'started', service, bootEnabled: true, linger: true });
  assert.ok(fs.existsSync(path.join(home, 'service-enabled')));
  assert.equal(fs.readFileSync(path.join(home, 'service-starts'), 'utf8'), 'enable --now -- remote-codex-android.service\n');
});

test('desktop setup reports a changed shared database and preserves the companion config', { skip: process.platform === 'win32' }, async t => {
  const { home, setup, sharing, configFile } = await fixture(t);
  await setup();
  const original = fs.readFileSync(configFile, 'utf8');
  sharing.folder = '~/changed schedules';
  await assert.rejects(setup(), /does not match the desktop sync database .*changed schedules/);
  assert.equal(fs.readFileSync(configFile, 'utf8'), original);

  sharing.host = 'different-server';
  assert.deepEqual(await setup(), { status: 'ready', service, bootEnabled: true, linger: true });
  assert.equal(fs.readFileSync(path.join(home, 'service-starts'), 'utf8'), 'enable --now -- remote-codex-android.service\n');
});

test('desktop setup checks the running database and SSH profile after a configuration edit', { skip: process.platform === 'win32' }, async t => {
  const { home, setup, options, sharing, configFile, live, openDatabase } = await fixture(t);
  await setup();
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  sharing.folder = '~/new schedules';
  config.database = path.join(home, 'new schedules/schedules.sqlite');
  fs.mkdirSync(path.dirname(config.database));
  fs.writeFileSync(config.database, '');
  fs.writeFileSync(configFile, JSON.stringify(config));
  await assert.rejects(setup(), /running Android companion is using a different database/);

  openDatabase(config.database);
  options.host = sharing.host = config.desktopHost = 'user@new-alias';
  options.port = sharing.port = config.desktopPort = 2200;
  fs.writeFileSync(configFile, JSON.stringify(config));
  await assert.rejects(setup(), /running Android companion uses a different SSH profile/);
  live.host = options.host;
  await assert.rejects(setup(), /running Android companion uses a different SSH profile/);
  live.port = options.port;
  assert.deepEqual(await setup(), { status: 'ready', service, bootEnabled: true, linger: true });
  assert.equal(fs.readFileSync(path.join(home, 'service-starts'), 'utf8'), 'enable --now -- remote-codex-android.service\n');
});

test('desktop setup reports denied lingering and can retry for a running managed service', { skip: process.platform === 'win32' }, async t => {
  const { home, setup } = await fixture(t);
  fs.writeFileSync(path.join(home, 'no-linger'), '');
  const deny = path.join(home, 'deny-linger');
  fs.writeFileSync(deny, '');
  assert.deepEqual(await setup(), { status: 'installed', service, bootEnabled: true, linger: false });
  assert.deepEqual(await setup(), { status: 'ready', service, bootEnabled: true, linger: false });
  fs.unlinkSync(deny);
  assert.deepEqual(await setup(), { status: 'ready', service, bootEnabled: true, linger: true });
  assert.equal(fs.readFileSync(path.join(home, 'service-starts'), 'utf8'), 'enable --now -- remote-codex-android.service\n');
});

test('desktop setup compares the open database descriptor even when its reported path still matches', { skip: process.platform === 'win32' }, async t => {
  const { setup, database, openDatabase, descriptorName } = await fixture(t);
  await setup();
  fs.renameSync(database, database + '.old');
  fs.writeFileSync(database, '');
  openDatabase(database + '.old');
  fs.writeFileSync(descriptorName, fs.realpathSync(database));
  await assert.rejects(setup(), /running Android companion is using a different database/);
  openDatabase(database);
  assert.deepEqual(await setup(), { status: 'ready', service, bootEnabled: true, linger: true });
});

test('desktop setup reports desktop companion units enabled only for this boot and preserves manual units', { skip: process.platform === 'win32' }, async t => {
  const { home, setup, unitFile } = await fixture(t);
  await setup();
  const enablement = path.join(home, 'service-enabled');
  fs.writeFileSync(enablement, 'enabled-runtime\n');
  assert.equal((await setup()).bootEnabled, true);
  assert.equal(fs.readFileSync(enablement, 'utf8').trim(), 'enabled');

  const manual = fs.readFileSync(unitFile, 'utf8').replace(/^# Installed by Remote Codex\n/, '');
  fs.writeFileSync(unitFile, manual);
  fs.writeFileSync(enablement, 'enabled-runtime\n');
  assert.deepEqual(await setup(), { status: 'ready', service, bootEnabled: false, linger: true });
  assert.equal(fs.readFileSync(enablement, 'utf8').trim(), 'enabled-runtime');
  fs.unlinkSync(enablement);
  assert.deepEqual(await setup(), { status: 'ready', service, bootEnabled: false, linger: true });
  assert.equal(fs.existsSync(enablement), false);
  assert.equal(fs.readFileSync(unitFile, 'utf8'), manual);
});

test('desktop setup reports boot enablement and the canonical service for a manual systemd alias', { skip: process.platform === 'win32' }, async t => {
  const { home, setup, unitFile } = await fixture(t);
  await setup();
  const canonical = 'custom-companion.service';
  const manual = fs.readFileSync(unitFile, 'utf8').replace(/^# Installed by Remote Codex\n/, '');
  fs.writeFileSync(path.join(path.dirname(unitFile), canonical), manual);
  fs.unlinkSync(unitFile);
  fs.symlinkSync(canonical, unitFile);
  const links = path.join(home, 'service-boot-links');
  const setLinks = (...locations) => fs.writeFileSync(links, locations.map(location => `  ${location}\n`).join(''));
  setLinks(unitFile, path.join(path.dirname(unitFile), 'default.target.wants', canonical));
  assert.deepEqual(await setup(), { status: 'ready', service: canonical, bootEnabled: true, linger: true });

  setLinks(unitFile);
  assert.deepEqual(await setup(), { status: 'ready', service: canonical, bootEnabled: false, linger: true });
  setLinks(unitFile, path.join(path.dirname(unitFile), 'companion.target.wants', canonical));
  assert.equal((await setup()).bootEnabled, false);
  fs.writeFileSync(path.join(home, 'boot-target'), 'companion.target\n');
  assert.equal((await setup()).bootEnabled, true);

  fs.unlinkSync(path.join(home, 'service-enabled'));
  assert.deepEqual(await setup(), { status: 'ready', service: canonical, bootEnabled: false, linger: true });
  assert.equal(fs.readFileSync(path.join(home, 'service-starts'), 'utf8'), 'enable --now -- remote-codex-android.service\n');
});

test('v6 upgrades check the profile and live database without starting legacy recovery', { skip: process.platform === 'win32' }, async t => {
  let legacyChecks = 0;
  const { home, setup, database, options, sharing, openDatabase, live } = await fixture(t, respond => {
    if (fs.existsSync(path.join(home, 'service-active')) && !fs.existsSync(path.join(app, '.mobile-v7'))) {
      legacyChecks++;
      db.exec('DELETE FROM mobile_archive_pending');
    }
    respond();
  });
  const app = path.join(home, '.local/share/remote-codex-android/app');
  await setup();
  for (const marker of ['.mobile-v7', '.mobile-v8', '.mobile-v9', '.mobile-v10', '.mobile-v11', '.mobile-v12', '.mobile-v13', '.mobile-v14', '.mobile-v15', '.mobile-v16']) fs.rmSync(path.join(app, marker), { force: true });
  const db = new (require('node:sqlite').DatabaseSync)(database);
  t.after(() => db.close());
  db.exec('CREATE TABLE mobile_archive_pending(machine TEXT, id TEXT, archived INTEGER, PRIMARY KEY(machine,id))');
  const machine = 'access:' + options.host + ':' + options.port;
  const insert = db.prepare('INSERT INTO mobile_archive_pending VALUES(?,?,0)');
  // Eight stalled reads would take 40 seconds in the v6 handshake.
  for (let i = 0; i < 8; i++) insert.run(machine, 'chat' + i);
  options.host = sharing.host = 'user@new-alias';
  await assert.rejects(setup(), /different SSH profile/);
  options.host = sharing.host = live.host;
  openDatabase(path.join(home, 'service-active'));
  await assert.rejects(setup(), /different database/);
  openDatabase(database);
  assert.equal(legacyChecks, 0);
  live.port++;
  await assert.rejects(setup(), /different SSH profile/);
  assert.ok(!fs.existsSync(path.join(app, '.mobile-v7')));
  live.port--;
  await setup();
  assert.equal(legacyChecks, 0);
  assert.ok(fs.existsSync(path.join(app, '.mobile-v16')));
  assert.equal(db.prepare('SELECT count(*) n FROM mobile_archive_pending').get().n, 8);
});

test('managed mobile upgrades preserve configuration and roll back a failed restart', { skip: process.platform === 'win32' }, async t => {
  const { home, setup, configFile } = await fixture(t);
  await setup();
  const config = fs.readFileSync(configFile, 'utf8');
  const app = path.join(home, '.local/share/remote-codex-android/app');
  fs.unlinkSync(path.join(app, '.mobile-v16'));
  fs.writeFileSync(path.join(app, 'android/companion/server.cjs'), 'previous');
  fs.writeFileSync(path.join(home, 'fail-restart'), '');
  await assert.rejects(setup(), /Restart interrupted/);
  assert.equal(fs.readFileSync(path.join(app, 'android/companion/server.cjs'), 'utf8'), 'previous');
  assert.deepEqual(fs.readdirSync(path.dirname(app)), ['app']);
  await setup();
  assert.equal(typeof require(path.join(app, 'android/companion/server.cjs')).createCompanion, 'function');
  await setup();
  assert.equal(fs.readFileSync(configFile, 'utf8'), config);
  assert.equal(fs.readFileSync(path.join(home, 'service-starts'), 'utf8').match(/restart/g).length, 2);
});

test('inactive companion upgrades roll back startup and verification failures without leaving staged bundles', { skip: process.platform === 'win32' }, async t => {
  const { home, setup, live } = await fixture(t);
  await setup();
  const app = path.join(home, '.local/share/remote-codex-android/app');
  fs.unlinkSync(path.join(app, '.mobile-v16'));
  fs.unlinkSync(path.join(home, 'service-active'));
  const previous = path.join(app, 'android/companion/server.cjs');
  fs.writeFileSync(previous, 'previous');
  fs.writeFileSync(path.join(home, 'fail-start'), '');
  await assert.rejects(setup(), /Start interrupted/);
  assert.equal(fs.readFileSync(previous, 'utf8'), 'previous');
  const enabled = path.join(home, 'service-enabled');
  fs.unlinkSync(enabled);
  live.port++;
  await assert.rejects(setup(), /different SSH profile/);
  assert.equal(fs.existsSync(enabled), false);
  fs.writeFileSync(enabled, 'enabled-runtime\n');
  await assert.rejects(setup(), /different SSH profile/);
  assert.equal(fs.readFileSync(enabled, 'utf8').trim(), 'enabled-runtime');
  fs.unlinkSync(enabled);
  live.port--;
  const partial = path.join(home, 'fail-after-enable');
  fs.writeFileSync(partial, '');
  await assert.rejects(setup(), /Enable partially failed/);
  fs.unlinkSync(partial);
  assert.equal(fs.existsSync(enabled), false);
  assert.equal(fs.existsSync(path.join(home, 'service-active')), false);
  assert.equal(fs.readFileSync(previous, 'utf8'), 'previous');
  assert.deepEqual(fs.readdirSync(path.dirname(app)), ['app']);
  assert.equal((await setup()).status, 'started');
  assert.equal(fs.readFileSync(enabled, 'utf8').trim(), 'enabled');
});

test('new phone companions inherit enabled SSH agents without copying private settings', { skip: process.platform === 'win32' }, async t => {
  const { setup, options, configFile } = await fixture(t);
  options.providerOptions = { zcode: { enabled: true, executablePath: '/opt/zcode', token: 'secret' }, claude: { enabled: false } };
  await setup();
  const saved = JSON.parse(fs.readFileSync(configFile));
  assert.equal(saved.zcode, true);
  assert.equal(saved.zcodePath, '/opt/zcode');
  assert.equal(saved.claude, undefined);
  assert.ok(!JSON.stringify(saved).includes('secret'));
});
