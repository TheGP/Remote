const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

function connectionOptions(value = {}) {
  const mode = value.mode ?? 'ssh';
  if (!['local', 'ssh'].includes(mode)) throw new Error('Choose Local or SSH.');
  const host = String(value.host || 'root@warmer').trim();
  const port = Number(value.port ?? 22);
  const key = String(value.key || '').trim();
  const cwd = String(value.cwd || '/root').trim();
  const localCwd = String(value.localCwd || os.homedir()).trim();
  const codexPath = String(value.executablePath ?? value.codexPath ?? '').trim();
  if (value.sharedServer !== undefined && typeof value.sharedServer !== 'boolean') throw new Error('Invalid shared server setting.');
  const sharedServer = value.sharedServer ?? false;
  if (mode === 'ssh') {
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.@:\[\]-]*$/.test(host)) throw new Error('Enter an SSH host such as root@warmer.');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SSH port must be between 1 and 65535.');
    if (!cwd.startsWith('/') || cwd.includes('\0')) throw new Error('Use an absolute folder on the server.');
    if (key.includes('\0')) throw new Error('Invalid SSH key path.');
  } else {
    if (!path.isAbsolute(localCwd) || localCwd.includes('\0')) throw new Error('Use an absolute local workspace folder.');
    if (codexPath && (!path.isAbsolute(codexPath) || codexPath.includes('\0'))) throw new Error('Use an absolute path to the Codex executable.');
  }
  return { mode, host, port, key, cwd, localCwd, codexPath, sharedServer };
}

function executableDirectories(extra = [], windowsNpm = true) {
  const directories = (process.env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir));
  directories.push(...extra);
  for (const root of [path.join(os.homedir(), '.local/share/nvm'), path.join(os.homedir(), '.nvm/versions/node')]) {
    try {
      for (const version of fs.readdirSync(root).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) directories.push(path.join(root, version, 'bin'));
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (windowsNpm && process.platform === 'win32' && process.env.APPDATA) directories.push(path.join(process.env.APPDATA, 'npm'));
  return directories;
}

function findExecutable(candidates) {
  return candidates.find(candidate => {
    try { fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK); return fs.statSync(candidate).isFile(); } catch { return false; }
  });
}

function findNode(directories) {
  return findExecutable(directories.map(dir => path.join(dir, process.platform === 'win32' ? 'node.exe' : 'node')));
}

function localCliLaunch(executable, directories, npmEntry, name) {
  let entry = fs.realpathSync(executable);
  if (/\.cmd$/i.test(entry)) entry = path.join(path.dirname(entry), npmEntry);
  const env = { ...process.env, PATH: [path.dirname(executable), ...directories].join(path.delimiter) };
  if (/\.m?js$/i.test(entry)) {
    fs.accessSync(entry, fs.constants.R_OK);
    const node = findNode([path.dirname(executable), ...directories]);
    if (!node) throw new Error(`Node.js is required by this ${name} installation but was not found.`);
    return { command: node, args: [entry], env };
  }
  return { command: entry, args: [], env };
}

module.exports = { connectionOptions, executableDirectories, findExecutable, findNode, localCliLaunch };
