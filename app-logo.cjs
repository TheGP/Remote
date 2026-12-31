const fs = require('node:fs');
const path = require('node:path');

const images = { classic: 'icon.png', clover: 'icon-clover.png' };

/** The icon that this computer shows for the running app. It is the same for all machines, so it has its own file. */
class AppLogo {
  constructor(directory) {
    this.file = path.join(directory, 'logo.json');
    let saved;
    // Without a readable choice the app looks as it always did.
    try { saved = JSON.parse(fs.readFileSync(this.file, 'utf8'))?.logo; } catch {}
    this.name = Object.hasOwn(images, saved) ? saved : 'classic';
  }
  get image() { return path.join(__dirname, 'assets', images[this.name]); }
  choose(name) {
    if (typeof name !== 'string' || !Object.hasOwn(images, name)) throw new Error('Unknown logo.');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify({ logo: name }), { mode: 0o600 });
    fs.renameSync(this.file + '.tmp', this.file);
    this.name = name;
  }
}

module.exports = { AppLogo };
