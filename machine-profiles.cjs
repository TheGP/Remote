const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { poolOptions } = require('./agent-pool.cjs');
const { connectionKey } = require('./providers.cjs');
const { writePrivate } = require('./shared-schedules.cjs');
const { PinStore } = require('./pins.cjs');
const { QueueStore } = require('./queues.cjs');
const { ScheduleStore } = require('./scheduler.cjs');
const { DraftStore, draftKey, transferRevision } = require('./drafts.cjs');

const draftFolder = /^[a-f0-9]{64}$/;
const damagedRecord = error => !error.code || ['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code);

function profile(id, { name = '', autoConnect = true }) {
  if (typeof name !== 'string' || name.trim().length > 80 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('Use a machine name up to 80 characters.');
  if (typeof autoConnect !== 'boolean') throw new Error('Invalid automatic connection setting.');
  return { id, name: name.trim(), autoConnect };
}

// Writes can fail before rename or during the directory flush afterwards.
function ifReplaced(file, revert) {
  if (!file) return revert;
  const inode = () => fs.statSync(file, { throwIfNoEntry: false })?.ino;
  const before = inode();
  return () => { if (inode() !== before) revert(); };
}
const restore = (file, value) => ifReplaced(file, () => value ? writePrivate(file, value) : fs.rmSync(file, { force: true }));

class MachineProfiles {
  constructor(root, machineKey) {
    this.machineKey = machineKey;
    this.root = root;
    this.fileMachines = new Map();
    this.ownerFile = path.join(root, 'machine-storage.json');
    this.owners = {};
    this.file = path.join(root, 'machines.json');
    let loading = this.file;
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(saved) || saved[0]?.id !== 'primary' || saved[0].removed || new Set(saved.map(item => item.id)).size !== saved.length) {
        throw new Error('Invalid saved machines.');
      }
      this.entries = saved.map(item => {
        this.directory(item.id);
        return { ...profile(item.id, item), ...(item.removed ? { removed: item.removed } : {}) };
      });
      if (fs.existsSync(this.ownerFile)) {
        loading = this.ownerFile;
        const owners = JSON.parse(fs.readFileSync(this.ownerFile, 'utf8'));
        if (!owners || typeof owners !== 'object' || Array.isArray(owners) ||
          Object.entries(owners).some(([key, id]) => !key.startsWith('access:') || !this.entries.some(entry => entry.id === id))) {
          throw new Error('Invalid machine storage index.');
        }
        this.owners = owners;
      } else for (const { id } of this.entries.slice(1)) {
        const marker = path.join(this.directory(id), 'legacy-import.json');
        loading = marker;
        if (fs.existsSync(marker)) this.owners[JSON.parse(fs.readFileSync(marker, 'utf8')).machine] = id;
      }
    } catch (error) {
      if (loading !== this.file || error.code !== 'ENOENT') this.loadError = `Could not load ${path.relative(root, loading)}. Repair the file and restart Remote before changing the machine list.`;
      this.owners = {};
      this.entries = [this.entries?.[0] ?? profile('primary', { autoConnect: !this.loadError })];
    }
  }

  list() { return this.entries.filter(item => !item.removed).map(item => ({ ...item })); }

  directory(id) {
    if (id === 'primary') return this.root;
    if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw new Error('Invalid machine ID.');
    return path.join(this.root, 'machines', id);
  }

  key(id) {
    const live = this.machineKey?.(id);
    if (live !== undefined) return live;
    try {
      return connectionKey(poolOptions(JSON.parse(fs.readFileSync(path.join(this.directory(id), 'connection.json'), 'utf8'))));
    } catch (error) {
      if (error.code === 'ENOENT' && id === 'primary') return connectionKey({ mode: 'local' });
      // The affected machine reports its own settings error and cannot auto-connect.
      return null;
    }
  }

  // A validated queue or draft filename includes the endpoint in its hash.
  // Cache only that identity, never the message bodies or attachments.
  async transferFiles(id, key) {
    const owner = this.owners[key] ?? 'primary';
    if (!key) return;
    const root = this.directory(owner);
    const drafts = new DraftStore(path.join(root, 'drafts'));
    // Removed profiles did not run the startup migration.
    if (this.entries.some(item => item.id === owner && item.removed)) await drafts.migratePrompts();
    if (owner === id) return;
    const files = [];
    const collect = async (directory, pattern, identify, cache = true) => {
      if (!fs.existsSync(directory)) return;
      for (const name of await fs.promises.readdir(directory)) {
        if (!pattern.test(name)) continue;
        const file = path.join(directory, name);
        try {
          const machine = (cache ? this.fileMachines.get(file) : undefined) ?? await identify(name, file);
          if (cache && machine) this.fileMachines.set(file, machine);
          if (machine === key) files.push(file);
        } catch (error) {
          // Leave damaged records in place. Filesystem failures still abort the move.
          if (!damagedRecord(error)) throw error;
        }
      }
    };
    const queues = new QueueStore(path.join(root, 'queues'));
    const read = file => fs.promises.readFile(file, 'utf8');
    await collect(queues.directory, /^[a-f0-9]{64}\.json$/, async (name, file) => queues.parseEntry(name, await read(file)).machine);
    for (const file of [drafts.lastFile(key), drafts.promptDirectory(key)]) if (fs.existsSync(file)) files.push(file);
    await collect(drafts.directory, draftFolder, async (name, folder) => drafts.parseEntry(name, await read(path.join(folder, 'draft.json'))).target.machine);
    await collect(path.join(drafts.directory, 'pending'), draftFolder, async (name, folder) => {
      await collect(folder, draftFolder, async (_, turn) => {
        const { target } = drafts.parseEntry(name, await read(path.join(turn, 'draft.json')));
        const held = JSON.parse(await read(path.join(turn, 'turn.json')));
        if (drafts.pendingFolder(target, typeof held === 'string' ? held : held.turnId) === turn) return target.machine;
      }, false);
    });
    return { owner, key, files };
  }

  importEndpoint(id, options, preferences, schedules, sessions, transfer, conversations) {
    const key = connectionKey(options);
    const owner = this.owners[key] ?? 'primary';
    if (owner === id) {
      if (id !== 'primary') preferences.readDisk();
      return;
    }
    if (transfer?.owner !== owner || transfer.key !== key) throw new Error('Machine settings changed during import. Try again.');
    const root = this.directory(owner), directory = this.directory(id);
    const sourceState = sessions.get(owner)?.conversations;
    const sourceDrafts = sessions.get(owner)?.drafts ?? new DraftStore(path.join(root, 'drafts'));
    if (sourceDrafts.hasPendingCaptures(pending => pending.target.machine === key)) throw new Error('Finish syncing drafts before moving this machine.');
    const original = sessions.get(owner)?.schedules ?? new ScheduleStore(path.join(root, 'schedules.json'));
    const file = path.join(directory, 'preferences.json');
    const before = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    const saved = structuredClone(before ?? { theme: 'system' });
    const source = path.join(root, 'preferences.json');
    const previous = fs.existsSync(source) ? JSON.parse(fs.readFileSync(source, 'utf8')) : {};
    saved.startupProjects ??= {};
    for (const field of ['startupProjects', 'conversationStates', 'conversationNotes', 'finishedThreads', 'archivedThreads',
      'threadOrders', 'threadOrderCutoffs', 'messagePins', 'messagePinOverflow', 'zcodeAutoReset']) {
      if (previous[field]?.[key] !== undefined) (saved[field] ??= {})[key] = previous[field][key];
      else if (Object.hasOwn(this.owners, key)) delete saved[field]?.[key];
    }
    const pins = new PinStore(path.join(root, 'pins.json'));
    const destination = new PinStore(path.join(directory, 'pins.json'));
    const pinKey = pins.key(options), ids = pins.read()[pinKey], oldPins = destination.read();
    const belongs = task => !task.sharedTo && (task.machine || 'access:local') === key;
    const tasks = original.tasks.filter(belongs);
    const drafts = path.join(root, 'drafts'), pending = path.join(drafts, 'pending');
    const pendingFolders = new Set();
    const undo = [];
    const exported = [], baseline = new Map();
    const destinationDrafts = conversations?.sync.canCapture() && conversations.drafts;
    if (destinationDrafts) {
      try {
        for (const entry of JSON.parse(fs.readFileSync(destinationDrafts.transferFile(key), 'utf8'))) {
          if (entry.target.machine === key) baseline.set(draftKey(entry.target), entry);
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    function protectImport(target, saved, revision = null) {
      const identity = draftKey(target), original = baseline.get(identity);
      baseline.delete(identity);
      const { id, project } = conversations.draftIdentity(target);
      const cached = conversations.catalog('draft', id, key);
      // Only a confirmed copy on this server can safely yield to a peer edit or deletion.
      const mapped = cached?.project || project;
      if (cached !== undefined && original?.syncedTo === conversations.shared.key && revision === original.revision &&
          (cached === null || (mapped ? conversations.binding(mapped, key) : target.threadId))) return;
      const stale = cached !== undefined && transferRevision(cached) !== (original?.revision ?? null);
      undo.push(destinationDrafts.prepareImport(target, saved, conversations.shared.key, stale));
    }
    function removeEmpty(folder) {
      fs.rmdirSync(folder);
      undo.push(() => fs.mkdirSync(folder, { mode: 0o700 }));
    }
    function rollback() {
      const errors = [];
      for (const revert of undo.reverse()) {
        try { revert(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, 'Could not restore all machine data after failed import.');
    }
    try {
      undo.push(restore(file, before));
      writePrivate(file, saved);
      preferences.readDisk();
      if (ids || (Object.hasOwn(this.owners, key) && oldPins[pinKey])) {
        undo.push(restore(destination.file, fs.existsSync(destination.file) ? oldPins : null));
        writePrivate(destination.file, { ...oldPins, [pinKey]: ids ?? [] });
      }
      for (const from of transfer.files) {
        const to = path.join(directory, path.relative(root, from));
        const parent = path.dirname(from);
        const turn = path.dirname(parent) === pending;
        if (fs.existsSync(to)) {
          if (turn) throw new Error('Both machines have a pending draft for the same turn.');
          if (parent !== drafts) throw new Error('Conflicting queue on the destination machine. Both queues have been kept.');
          if (from.endsWith('.json')) continue;
          if (fs.readdirSync(to).length) throw new Error('Conflicting draft on the destination machine. Both drafts have been kept.');
          removeEmpty(to);
        }
        if (parent === drafts && draftFolder.test(path.basename(from))) {
          let saved, revision;
          try {
            saved = sourceDrafts.parseEntry(path.basename(from), fs.readFileSync(path.join(from, 'draft.json'), 'utf8'));
            revision = transferRevision(saved);
          } catch (error) {
            if (!damagedRecord(error)) throw error;
            continue;
          }
          const cached = sourceState?.catalog('draft', sourceState.draftIdentity(saved.target).id, key);
          const syncedTo = transferRevision(cached) === revision ? sourceState.shared.key : undefined;
          exported.push({ target: saved.target, revision, syncedTo });
          if (destinationDrafts) protectImport(saved.target, saved, revision);
        }
        fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
        fs.renameSync(from, to);
        undo.push(() => fs.renameSync(to, from));
        if (turn) pendingFolders.add(parent);
      }
      // Only drafts that actually left this profile can have been consumed while away.
      for (const { target } of baseline.values()) {
        if (!fs.statSync(sourceDrafts.folder(target), { throwIfNoEntry: false }) &&
            !fs.statSync(path.join(destinationDrafts.folder(target), 'draft.json'), { throwIfNoEntry: false })) protectImport(target, null);
      }
      const manifest = sourceDrafts.transferFile(key);
      const prior = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')) : null;
      if (exported.length || prior) {
        undo.push(restore(manifest, prior));
        writePrivate(manifest, exported);
      }
      for (const folder of pendingFolders) if (!fs.readdirSync(folder).length) removeEmpty(folder);
      if (tasks.length) {
        const old = schedules.tasks, existing = new Set(old.map(task => task.id));
        const all = original.tasks;
        const restoreSource = ifReplaced(original.file, () => original.save(all));
        const restoreDestination = ifReplaced(schedules.file, () => schedules.save(old));
        // Keep the copy if restoring the source fails.
        undo.push(() => { restoreSource(); restoreDestination(); });
        schedules.save([...old, ...tasks.filter(task => !existing.has(task.id))]);
        original.save(all.filter(task => !belongs(task)));
      }
      const owners = this.owners;
      const updated = { ...owners, [key]: id };
      const restoreOwners = restore(this.ownerFile, fs.existsSync(this.ownerFile) ? owners : null);
      undo.push(() => { this.owners = owners; restoreOwners(); });
      writePrivate(this.ownerFile, updated);
      this.owners = updated;
      sessions.get(owner)?.drafts.lastTargets.delete(key);
      return rollback;
    } catch (error) {
      rollback();
      throw error;
    }
  }

  assertUnique(id, options) {
    const key = connectionKey(options);
    if (this.entries.some(item => !item.removed && item.id !== id && this.key(item.id) === key)) {
      throw new Error('This machine is already in the list.');
    }
  }

  update(change, onAdded) {
    if (this.loadError) throw new Error(this.loadError);
    let next = this.entries.slice(), addition;
    if (change?.action === 'add') {
      const value = change.options;
      if (!['local', 'ssh'].includes(value?.mode) || value.mode === 'ssh' && (typeof value.host !== 'string' || !value.host.trim())) throw new Error('Choose a local machine or enter an SSH host.');
      const options = poolOptions(value);
      this.assertUnique(null, options);
      // Removing a machine leaves its drafts, schedules and other local data in place.
      const key = connectionKey(options);
      const id = next.find(item => item.removed === key)?.id ?? randomUUID();
      next = next.filter(item => item.id !== id);
      next.push(profile(id, change));
      addition = { directory: this.directory(id), options };
    } else {
      const index = next.findIndex(item => !item.removed && item.id === change?.id);
      if (index < 0) throw new Error('Unknown machine.');
      const item = next[index];
      if (change.action === 'edit') next[index] = profile(item.id, { ...item, ...change });
      else if (change.action === 'remove' && index > 0) next[index] = { ...item, removed: this.key(item.id) || item.id };
      else throw new Error('Invalid machine action.');
    }
    const rollback = restore(this.file, fs.existsSync(this.file) ? this.entries : null);
    let created, restoreConnection;
    try {
      if (addition) {
        const { directory, options } = addition;
        if (fs.mkdirSync(directory, { recursive: true, mode: 0o700 })) created = directory;
        const preferences = path.join(directory, 'preferences.json');
        if (!fs.existsSync(preferences)) {
          const original = path.join(this.root, 'preferences.json');
          if (fs.existsSync(original)) {
            const { theme, shortcuts, completionSound, completionVolume, skipTestDiffs, fileOpener } = JSON.parse(fs.readFileSync(original, 'utf8'));
            writePrivate(preferences, { theme: theme ?? 'system', startupProjects: {}, shortcuts, completionSound, completionVolume, skipTestDiffs, fileOpener });
          }
        }
        const connection = path.join(directory, 'connection.json');
        if (!created) {
          const previous = fs.existsSync(connection) && fs.readFileSync(connection);
          restoreConnection = ifReplaced(connection, () => {
            if (!previous) return fs.rmSync(connection, { force: true });
            fs.writeFileSync(connection + '.tmp', previous, { mode: 0o600 });
            fs.renameSync(connection + '.tmp', connection);
          });
        }
        writePrivate(connection, options);
      }
      writePrivate(this.file, next);
      if (addition) onAdded?.(next.at(-1).id);
    } catch (error) {
      try { rollback(); } finally { restoreConnection?.(); }
      // A failed import rollback may have left the only copy of a draft here.
      if (created && !(error instanceof AggregateError)) fs.rmSync(created, { recursive: true, force: true });
      throw error;
    }
    this.entries = next;
    return this.list();
  }
}

module.exports = { MachineProfiles };
