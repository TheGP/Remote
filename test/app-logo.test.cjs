const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AppLogo } = require('../app-logo.cjs');

const root = path.join(__dirname, '..'), read = file => fs.readFileSync(path.join(root, file), 'utf8');
const size = file => { const png = fs.readFileSync(path.join(root, file)); return [png.toString('latin1', 1, 4), png.readUInt32BE(16), png.readUInt32BE(20)]; };

test('the R stays the logo until someone chooses another one, and the choice survives a restart', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-logo-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const logo = new AppLogo(path.join(directory, 'profile'));
  assert.deepEqual([logo.name, path.basename(logo.image)], ['classic', 'icon.png']);
  logo.choose('clover');
  assert.deepEqual([logo.name, path.basename(logo.image)], ['clover', 'icon-clover.png']);
  assert.equal(new AppLogo(path.join(directory, 'profile')).name, 'clover');
  for (const name of ['', '__proto__', 'constructor', '../icon', null, undefined, 1]) assert.throws(() => logo.choose(name), /Unknown logo/);
  assert.equal(logo.name, 'clover');
  logo.choose('classic');
  assert.equal(new AppLogo(path.join(directory, 'profile')).name, 'classic');
  for (const text of ['', '{', 'null', '{"logo":"__proto__"}', '{"logo":"gone"}']) {
    fs.writeFileSync(path.join(directory, 'profile', 'logo.json'), text);
    assert.equal(new AppLogo(path.join(directory, 'profile')).name, 'classic', text);
  }
});

test('every device has the picture of every logo in the settings', () => {
  const choices = [...read('index.html').match(/<select id="logo-select">.*?<\/select>/)[0].matchAll(/value="(\w+)"/g)].map(match => match[1]);
  assert.deepEqual(choices, ['classic', 'clover']);
  assert.deepEqual(size('assets/icon-clover.png'), size('assets/icon.png'));
  const catalog = 'ios/RemoteCodex/Assets.xcassets/';
  assert.deepEqual(size(catalog + 'Clover.appiconset/icon.png'), ['PNG', 1024, 1024]);
  assert.equal(read(catalog + 'Clover.appiconset/Contents.json'), read(catalog + 'AppIcon.appiconset/Contents.json'));
  assert.equal(read('ios/RemoteCodex.xcodeproj/project.pbxproj').match(/ALTERNATE_APPICON_NAMES = Clover;/g).length, 2);
  const drawables = 'android/app/src/main/res/drawable-nodpi/';
  assert.deepEqual(size(drawables + 'remote_codex_launcher_clover.png'), size(drawables + 'remote_codex_launcher.png'));
});

test('Android starts with exactly one entry on the home screen, the R', () => {
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  const entries = [...manifest.matchAll(/<(activity|activity-alias) ([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/g)].filter(match => match[4]?.includes('category.LAUNCHER'));
  assert.deepEqual(entries.map(([, , attributes]) => [attributes.match(/name="\.(\w+)"/)[1], attributes.match(/enabled="(\w+)"/)[1]]), [['LogoClassic', 'true'], ['LogoClover', 'false']]);
  assert.ok(entries.every(([, , attributes]) => attributes.includes('android:targetActivity=".MainActivity"')));
});
