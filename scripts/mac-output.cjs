// Keep the fixed build directory used by local installs and release tooling.
const fs = require('node:fs');
const path = require('node:path');
for (const arch of ['x64', 'arm64']) {
  const build = path.join(__dirname, '../dist/Remote-darwin-' + arch);
  if (!fs.existsSync(path.join(build, 'Remote.app'))) continue;
  const destination = path.join(__dirname, '../dist/Remote Codex-darwin-' + arch);
  fs.mkdirSync(destination, { recursive: true });
  for (const app of ['Remote Codex.app', 'Remote.app']) fs.rmSync(path.join(destination, app), { recursive: true, force: true });
  for (const entry of fs.readdirSync(build)) fs.renameSync(path.join(build, entry), path.join(destination, entry));
  fs.rmdirSync(build);
}
