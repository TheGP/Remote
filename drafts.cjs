const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const mimeExtensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const hours = new Set([0, ...Array.from({ length: 24 }, (_, index) => index + 1), 48, 72, 96, 120, 144, 168]);
const reasoningFlags = ['explicitDefault', 'inheritEffort'];
const draftSettings = ['hours', 'repeatHours', 'model', 'effort', ...reasoningFlags, 'mode', 'access'];
const draftBaselineFields = ['text', 'runAt', ...draftSettings];
const draftPatchFields = [...draftBaselineFields, 'images'];
const hash = value => createHash('sha256').update(value).digest('hex');
const validDraftRevision = value => value === null || typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function draftRevision(value) {
  if (!value) return null;
  const fields = draftBaselineFields.map(key => {
    if (reasoningFlags.includes(key)) return value[key] === true;
    if (key === 'effort' && value.inheritEffort === true) return null;
    return value[key] ?? null;
  });
  return hash(JSON.stringify([fields, value.images]));
}

// Local images use content-addressed filenames, synced images carry the digest directly.
function transferRevision(value) {
  if (!value) return null;
  const images = value.images.map(image => [image.name, image.mime, image.hash ?? path.parse(image.file).name.slice('image-'.length)]);
  return draftRevision({ ...value, images });
}

function normalizeTarget(target) {
  if (!target || typeof target.machine !== 'string' || !target.machine.startsWith('access:') || target.machine.length > 500 || !['composer', 'edit-message', 'edit-queue', 'edit-schedule'].includes(target.kind) || typeof target.cwd !== 'string' || target.cwd.length > 4096 || target.cwd.includes('\0')) throw new Error('Invalid draft target.');
  for (const key of ['threadId', 'projectId', 'itemId']) if (target[key] != null && (typeof target[key] !== 'string' || !target[key] || target[key].length > 200)) throw new Error('Invalid draft target.');
  if (target.kind !== 'composer' && (!target.threadId || !target.itemId)) throw new Error('Invalid editor draft target.');
  return { machine: target.machine, kind: target.kind, cwd: target.cwd, threadId: target.threadId || null, projectId: target.projectId || null, itemId: target.itemId || null };
}
function draftKey(target) {
  const value = normalizeTarget(target);
  return JSON.stringify([value.machine, value.kind, value.threadId || [value.cwd, value.projectId], value.itemId]);
}

function validPromptIndex(index) {
  if (!index || typeof index !== 'object' || Array.isArray(index)) return false;
  const entries = Object.entries(index);
  return entries.length > 0 && entries.every(([key, slots]) =>
    /^[a-f0-9]{64}$/.test(key) && Array.isArray(slots) && slots.length &&
    slots.every((n, i) => Number.isSafeInteger(n) && n > 0 && (!i || n < slots[i - 1])));
}

class DraftStore {
  constructor(directory) {
    this.directory = directory;
    this.lastTargets = new Map();
    this.promptFolders = new Map();
    this.pendingCaptures = new Map();
    this.captureDirectory = path.join(directory, 'captures');
    this.unreadableCaptures = new Set();
    this.recoverCaptures();
  }
  recoverCaptures() {
    this.pendingCaptures.clear();
    this.unreadableCaptures.clear();
    const legacy = path.join(this.directory, 'pending-captures.json');
    try {
      for (const pending of JSON.parse(fs.readFileSync(legacy, 'utf8'))) {
        const file = this.capturePath(draftKey(pending.target));
        if (!fs.existsSync(file)) this.write(file, pending);
      }
      fs.unlinkSync(legacy);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.unreadableCaptures.add(null);
        console.error('Could not migrate pending drafts:', error.message);
        return;
      }
    }
    let names;
    try { names = fs.readdirSync(this.captureDirectory); }
    catch (error) {
      if (error.code !== 'ENOENT') {
        this.unreadableCaptures.add(null);
        console.error('Could not list pending drafts:', error.message);
      }
      return;
    }
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const file = path.join(this.captureDirectory, name);
      try {
        const pending = JSON.parse(fs.readFileSync(file, 'utf8')), key = draftKey(pending.target);
        if (file !== this.capturePath(key) || !validDraftRevision(pending.revision)) throw new Error('Invalid pending draft capture.');
        if (this.matchesCapture(pending)) this.pendingCaptures.set(key, pending);
        else fs.unlinkSync(file);
      } catch (error) {
        this.unreadableCaptures.add(file);
        console.error('Could not recover pending draft:', error.message);
      }
    }
  }
  hasPendingCaptures(matches) {
    return this.unreadableCaptures.size > 0 || [...this.pendingCaptures.values()].some(matches);
  }
  captureUnreadable(key) {
    return this.unreadableCaptures.has(null) || this.unreadableCaptures.size > 0 && this.unreadableCaptures.has(this.capturePath(key));
  }
  capturePath(key) { return path.join(this.captureDirectory, hash(key) + '.json'); }
  matchesCapture(pending) {
    const revision = draftRevision(this.metadata(pending.target));
    return revision === pending.revision || revision === pending.previousRevision;
  }
  // Journal before committing the draft so a failed outbox needs no further writes.
  prepareCapture(target, revision, namespace, stale = false) {
    const key = draftKey(target), previous = this.pendingCaptures.get(key);
    if (this.captureUnreadable(key)) throw new Error('Could not recover this pending draft. Try again shortly.');
    if (previous && previous.namespace !== namespace) throw new Error('Finish syncing this draft before changing servers.');
    const pending = { target: normalizeTarget(target), revision, namespace, stale: stale || previous?.stale === true };
    // If the replacement fails, the previous unsynced revision still needs uploading.
    if (previous) pending.previousRevision = draftRevision(this.metadata(target));
    this.write(this.capturePath(key), pending);
    this.pendingCaptures.set(key, pending);
  }
  transferFile(machine) { return path.join(this.directory, 'transferred-' + hash(machine) + '.json'); }
  prepareImport(target, saved, namespace, stale) {
    const key = draftKey(target);
    if (this.pendingCaptures.has(key)) throw new Error('Finish syncing drafts before moving this machine.');
    this.prepareCapture(target, draftRevision(saved), namespace, stale);
    return () => this.finishCapture(key);
  }
  finishCapture(key) {
    fs.unlinkSync(this.capturePath(key));
    this.pendingCaptures.delete(key);
  }
  deferIncoming(target, namespace, newer) {
    if (!this.pendingCaptures.size && !this.unreadableCaptures.size) return false;
    const key = draftKey(target);
    if (this.captureUnreadable(key)) {
      // Keep the old sync baseline so a peer edit still conflicts after recovery.
      if (newer) throw new Error('Could not recover this pending draft. Try again shortly.');
      return true;
    }
    const pending = this.pendingCaptures.get(key);
    if (!pending) return false;
    if (newer && pending.namespace === namespace && !pending.stale) {
      this.prepareCapture(target, pending.revision, namespace, true);
    }
    return true;
  }
  folders() {
    try { return fs.readdirSync(this.directory).filter(file => /^[a-f0-9]{64}$/.test(file)); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  list() {
    return this.folders().map(file => {
      try { return this.parseEntry(file, fs.readFileSync(path.join(this.directory, file, 'draft.json'), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    }).filter(Boolean);
  }
  promptDirectory(machine) { return path.join(this.directory, `prompts-${hash(machine)}`); }
  promptFile(machine) { return path.join(this.promptDirectory(machine), 'index.json'); }
  promptIndex(machine) {
    const file = this.promptFile(machine);
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat && !fs.existsSync(this.promptDirectory(machine))) return {};
    const cached = this.prompts;
    if (stat && cached?.file === file && cached.ino === stat.ino && cached.mtime === stat.mtimeNs) return cached.index;
    if (stat) {
      try {
        const index = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (validPromptIndex(index)) {
          this.prompts = { file, ino: stat.ino, mtime: stat.mtimeNs, index };
          return index;
        }
      } catch (error) { if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error; }
    }
    // An existing machine directory means the index was lost or damaged.
    const index = {};
    for (const name of this.folders()) {
      let target;
      try { target = this.parseEntry(name, fs.readFileSync(path.join(this.directory, name, 'draft.json'), 'utf8')).target; }
      catch (error) {
        if (error.code && !['ENOENT', 'EISDIR', 'ENOTDIR'].includes(error.code)) throw error;
        continue;
      }
      if (target.machine === machine) this.indexPrompt(target, true, index);
    }
    this.finishPromptIndex(machine, index);
    return index;
  }
  writePromptIndex(machine, index) {
    if (Object.keys(index).length) this.write(this.promptFile(machine), index);
    else fs.rmSync(this.promptDirectory(machine), { recursive: true, force: true });
    this.prompts = null;
  }
  finishPromptIndex(machine, index) {
    for (const slots of Object.values(index)) slots.sort((a, b) => b - a);
    this.writePromptIndex(machine, index);
  }
  indexPrompt(target, present, building) {
    if (target.kind !== 'composer' || target.threadId || !target.itemId) return;
    const slot = Number(/^prompt-([1-9][0-9]*)$/.exec(target.itemId)?.[1]);
    if (!Number.isSafeInteger(slot)) return;
    const key = hash(draftKey({ ...target, itemId: null }));
    if (building) {
      (building[key] ??= []).push(slot);
      return;
    }
    const index = this.promptIndex(target.machine), slots = index[key] || [];
    if (slots.includes(slot) === present) return;
    const next = present ? [...slots, slot].sort((a, b) => b - a) : slots.filter(value => value !== slot);
    const updated = { ...index, [key]: next };
    if (!next.length) delete updated[key];
    this.writePromptIndex(target.machine, updated);
  }
  async migratePrompts() {
    const marker = path.join(this.directory, 'prompts-indexed-v2.json');
    if (fs.existsSync(marker)) return;
    // Older builds only stored slot numbers inside the hashed draft folders.
    const files = this.folders(), indexes = new Map();
    for (let offset = 0; offset < files.length; offset += 100) {
      await Promise.all(files.slice(offset, offset + 100).map(async file => {
        let target;
        try {
          const text = await fs.promises.readFile(path.join(this.directory, file, 'draft.json'), 'utf8');
          target = this.parseEntry(file, text).target;
        } catch (error) {
          if (error.code && !['ENOENT', 'EISDIR', 'ENOTDIR'].includes(error.code)) throw error;
          return;
        }
        if (!indexes.has(target.machine)) indexes.set(target.machine, {});
        this.indexPrompt(target, true, indexes.get(target.machine));
      }));
    }
    for (const [machine, index] of indexes) if (Object.keys(index).length) this.finishPromptIndex(machine, index);
    this.write(marker, true);
  }
  newChatDrafts(target, { reserved, onError, activeOnly } = {}) {
    target = normalizeTarget(target);
    if (target.kind !== 'composer' || target.threadId || target.itemId) throw new Error('Invalid new chat draft.');
    const slots = this.promptIndex(target.machine)[hash(draftKey(target))] || [];
    const numbered = index => ({ ...target, itemId: 'prompt-' + index });
    const latest = slots.find(slot => Number.isSafeInteger(slot) && slot > 0 && fs.existsSync(path.join(this.folder(numbered(slot)), 'draft.json'))) || 0;
    const active = latest ? numbered(latest) : target;
    let next = latest + 1, mainReserved = false;
    const empty = reserved && !latest && !fs.existsSync(path.join(this.folder(target), 'draft.json'));
    try {
      mainReserved = empty && reserved(target);
      if (activeOnly && !mainReserved) return { target: active };
      while (Number.isSafeInteger(next) && reserved?.(numbered(next))) next++;
    } catch (error) {
      if (!onError) throw error;
      onError(error);
      // Stay clear of ordinary slot numbers until the sync outbox is readable again.
      mainReserved = empty;
      next = Math.max(next, Date.now());
    }
    if (!Number.isSafeInteger(next)) throw new Error('No draft slots available.');
    const nextTarget = numbered(next);
    return { target: mainReserved ? nextTarget : active, nextTarget };
  }
  parseEntry(file, text) {
    const value = JSON.parse(text);
    if (hash(draftKey(value.target)) !== file) throw new Error('Invalid saved draft identity.');
    return this.validateMetadata(value.target, value);
  }
  folder(target) { return path.join(this.directory, hash(draftKey(target))); }
  write(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file + '.tmp', JSON.stringify(value), { mode: 0o600 }); fs.renameSync(file + '.tmp', file);
  }
  parseMetadata(target, text) {
    return this.validateMetadata(target, JSON.parse(text));
  }
  validateMetadata(target, value) {
    if (value.version !== 1 || draftKey(value.target) !== draftKey(target) || typeof value.text !== 'string' || !Array.isArray(value.images)) throw new Error('Invalid saved draft.');
    return value;
  }
  metadata(target) {
    try { return this.parseMetadata(target, fs.readFileSync(path.join(this.folder(target), 'draft.json'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async indicators(machine, threadIds, onError = () => {}) {
    const pending = [];
    for (let offset = 0; offset < threadIds.length; offset += 100) {
      const present = await Promise.all(threadIds.slice(offset, offset + 100).map(async threadId => {
        const target = { machine, kind: 'composer', threadId, cwd: '' };
        try {
          const value = this.parseMetadata(target, await fs.promises.readFile(path.join(this.folder(target), 'draft.json'), 'utf8'));
          return value.text.trim() || value.images.length ? threadId : null;
        } catch (error) {
          if (error.code !== 'ENOENT') onError(error);
          return null;
        }
      }));
      pending.push(...present.filter(Boolean));
    }
    return pending;
  }
  lastFile(machine) { return path.join(this.directory, `last-${hash(machine)}.json`); }
  folderPrompt(machine, digest, itemId) {
    const cwd = this.promptFolders.get(JSON.stringify([machine, digest]));
    if (cwd !== undefined) return { machine, kind: 'composer', cwd, projectId: null, threadId: null, itemId };
  }
  remember(target) {
    target = normalizeTarget(target); const signature = JSON.stringify(target);
    if (this.lastTargets.get(target.machine) === signature) return;
    // Older synced prompts only recorded a folder hash. Remember local paths as they open.
    if (!target.threadId && !target.projectId) this.promptFolders.set(JSON.stringify([target.machine, hash(target.cwd)]), target.cwd);
    try {
      this.write(this.lastFile(target.machine), target);
      this.lastTargets.set(target.machine, signature);
    } catch (error) { console.error('Could not remember last draft:', error.message); }
  }
  readImages(target, images, folder = this.folder(target)) {
    if (!images.length) return [];
    return images.map(image => {
      if (!image || !Object.hasOwn(mimeExtensions, image.mime) || !/^image-[a-f0-9]{64}\.(png|jpg|webp|gif)$/.test(image.file)) throw new Error('Invalid saved draft image.');
      const data = fs.readFileSync(path.join(folder, image.file));
      return { name: image.name, size: data.length, url: `data:${image.mime};base64,${data.toString('base64')}` };
    });
  }
  read(target) {
    const value = this.metadata(target);
    if (!value) return null;
    const revision = draftRevision(value);
    const marker = path.join(this.folder(target), 'turn.json');
    const held = fs.existsSync(marker) && JSON.parse(fs.readFileSync(marker, 'utf8'));
    return { ...value, revision, images: this.readImages(target, value.images),
      ...(held?.revision === revision && { recovery: held.recovery, recoveredTurnId: held.turnId }) };
  }
  pendingFolder(target, turnId) {
    if (target?.kind !== 'composer' || !target.threadId || target.itemId) throw new Error('Invalid pending draft target.');
    const root = path.join(this.directory, 'pending', hash(draftKey(target)));
    if (turnId === undefined) return root;
    if (typeof turnId !== 'string' || !turnId || turnId.length > 200) throw new Error('Invalid pending turn.');
    return path.join(root, hash(turnId));
  }
  pendingTurns(target) {
    if (target.kind !== 'composer' || !target.threadId || target.itemId) return [];
    const root = this.pendingFolder(target);
    let files;
    try { files = fs.readdirSync(root); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return files.filter(file => /^[a-f0-9]{64}$/.test(file)).map(file => {
      const held = JSON.parse(fs.readFileSync(path.join(root, file, 'turn.json'), 'utf8'));
      const turnId = typeof held === 'string' ? held : held.turnId;
      if (this.pendingFolder(target, turnId) !== path.join(root, file)) throw new Error('Invalid pending turn.');
      const pending = { turnId, previousTurnId: held.recovery?.previousTurnId };
      if (target.threadId.startsWith('agent:zcode:')) {
        const metadata = this.parseMetadata(target, fs.readFileSync(path.join(root, file, 'draft.json'), 'utf8'));
        pending.text = metadata.text.trim();
        pending.attachmentCount = metadata.images.length;
        pending.historyEpoch = held.recovery?.historyEpoch;
        pending.sourceCommandId = held.recovery?.sourceCommandId;
      }
      return pending;
    });
  }
  hold(target, turnId, revision, recovery) {
    const folder = this.pendingFolder(target, turnId);
    fs.mkdirSync(path.dirname(folder), { recursive: true, mode: 0o700 });
    // Move the draft and all its attachments together, outside the synced draft list.
    this.write(path.join(this.folder(target), 'turn.json'), { turnId, revision, recovery });
    fs.renameSync(this.folder(target), folder);
  }
  settle(target, turnId, action, prepare) {
    if (turnId === undefined) throw new Error('Missing pending turn.');
    const folder = this.pendingFolder(target, turnId);
    if (action === 'confirm' || action === 'restore' && !this.metadata(target)) {
      if (action === 'confirm') fs.rmSync(folder, { recursive: true, force: true });
      else {
        prepare?.(target, draftRevision(this.parseMetadata(target, fs.readFileSync(path.join(folder, 'draft.json'), 'utf8'))));
        fs.renameSync(folder, this.folder(target));
      }
      try { fs.rmdirSync(path.dirname(folder)); } catch { /* Other turns may still be pending. */ }
      return null;
    }
    if (action !== 'restore' && action !== 'queue') throw new Error('Invalid pending draft action.');
    const saved = this.parseMetadata(target, fs.readFileSync(path.join(folder, 'draft.json'), 'utf8'));
    const { recovery } = JSON.parse(fs.readFileSync(path.join(folder, 'turn.json'), 'utf8'));
    return { ...saved, recovery, images: this.readImages(target, saved.images, folder) };
  }
  last(machine) {
    try {
      const target = normalizeTarget(JSON.parse(fs.readFileSync(this.lastFile(machine), 'utf8')));
      if (target.machine !== machine) throw new Error('Invalid draft machine.');
      const draft = this.read(target); return draft || this.pendingTurns(target).length ? { target, draft } : null;
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  save(target, patch, prepare, { replace = false, resolutionId } = {}) {
    target = normalizeTarget(target);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(key => !draftPatchFields.includes(key))) throw new Error('Invalid draft change.');
    if ('runAt' in patch && (typeof patch.runAt !== 'string' || patch.runAt.length > 40 || patch.runAt && !Number.isFinite(Date.parse(patch.runAt)))) throw new Error('Invalid draft date.');
    if ('text' in patch && typeof patch.text !== 'string' || 'hours' in patch && !hours.has(patch.hours) || 'repeatHours' in patch && !hours.has(patch.repeatHours) || 'mode' in patch && !['default', 'plan'].includes(patch.mode) || 'access' in patch && !['read-only', 'workspace-write', 'danger-full-access'].includes(patch.access)) throw new Error('Invalid draft settings.');
    for (const key of ['model', 'effort']) if (key in patch && (typeof patch[key] !== 'string' || patch[key].length > 200)) throw new Error('Invalid draft settings.');
    if (reasoningFlags.some(key => key in patch && typeof patch[key] !== 'boolean')) throw new Error('Invalid draft reasoning preference.');
    const previous = !replace && this.metadata(target) || { version: 1, target, text: '', images: [] };
    const value = { ...previous, ...patch, target, updatedAt: Date.now() };
    if (!target.threadId) value.writeId = resolutionId || randomUUID();
    delete value.resolutionId;
    const folder = this.folder(target);
    if ('images' in patch) {
      if (!Array.isArray(patch.images) || patch.images.length > 10) throw new Error('Invalid draft images.');
      let total = 0;
      value.images = patch.images.map(image => {
        const match = typeof image?.url === 'string' && image.url.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([a-zA-Z0-9+/]+={0,2})$/);
        if (!match || typeof image.name !== 'string' || image.name.length > 500) throw new Error('Invalid draft image.');
        const data = Buffer.from(match[2], 'base64'); total += data.length;
        if (total > 20 * 1024 * 1024) throw new Error('Draft images exceed 20 MB.');
        const file = `image-${hash(data)}.${mimeExtensions[match[1]]}`;
        fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
        if (!fs.existsSync(path.join(folder, file))) fs.writeFileSync(path.join(folder, file), data, { mode: 0o600 });
        return { name: image.name, size: data.length, mime: match[1], file };
      });
    }
    const empty = target.kind === 'composer' && !value.text && !value.images.length;
    if (empty) this.clear(target, prepare);
    else {
      this.indexPrompt(target, true);
      prepare?.(target, draftRevision(value));
      this.write(path.join(folder, 'draft.json'), value);
      const used = new Set(value.images.map(image => image.file));
      for (const file of fs.readdirSync(folder)) if (/^image-[a-f0-9]{64}\.(png|jpg|webp|gif)$/.test(file) && !used.has(file)) {
        try { fs.unlinkSync(path.join(folder, file)); } catch (error) { if (error.code !== 'ENOENT') console.error('Could not remove old draft image:', error.message); }
      }
    }
    this.remember(target);
    return empty ? null : value;
  }
  clear(target, prepare) {
    prepare?.(target, null);
    fs.rmSync(this.folder(target), { recursive: true, force: true });
    this.indexPrompt(target, false);
  }
  move(source, target, expectedRevision, prepare) {
    if (draftKey(source) === draftKey(target)) return null;
    const saved = this.metadata(source);
    if (!saved || expectedRevision !== undefined && draftRevision(saved) !== expectedRevision || this.metadata(target)) return null;
    const patch = { text: saved.text, images: this.readImages(source, saved.images) };
    for (const key of draftSettings) if (saved[key] !== undefined) patch[key] = saved[key];
    prepare?.(source, null);
    try {
      const moved = this.save(target, patch, prepare);
      this.clear(source);
      return draftRevision(moved);
    } catch (error) {
      // A failed index update after removal must not delete the only remaining copy.
      if (this.metadata(source)) {
        if (saved.images.some(image => !fs.existsSync(path.join(this.folder(source), image.file)))) this.save(source, patch);
        if (this.metadata(target)) this.clear(target);
        this.remember(source);
        for (const key of [draftKey(source), draftKey(target)]) {
          const pending = this.pendingCaptures.get(key);
          if (pending && !this.matchesCapture(pending)) this.finishCapture(key);
        }
      }
      throw error;
    }
  }
}

function registerDraftIpc(ipcMain, drafts, checkSender, onError = () => {}, capture = () => {}, namespace = () => null, canCapture = () => true, promptReserved) {
  const autosaves = new WeakMap(), { pendingCaptures } = drafts;
  const changed = (target, skipEmpty = false) => {
    if (!pendingCaptures.size) return;
    const key = draftKey(target), pending = pendingCaptures.get(key);
    if (!pending) return;
    try {
      if (!canCapture()) return;
      if (!skipEmpty || pending.revision !== null) capture(target, pending.stale);
      drafts.finishCapture(key);
    } catch (error) { onError(error); }
  };
  const request = (operation, event, target, patch, expected, writeId, deferred = false) => {
    try {
      checkSender(event);
      let value, stale = false, write, revision;
      const prepare = (target, next) => {
        revision = next;
        try {
          if (!canCapture() && !pendingCaptures.has(draftKey(target))) return;
        } catch (error) { onError(error); }
        drafts.prepareCapture(target, next, namespace(), stale);
      };
      if (operation === 'draft-revision') return { value: draftRevision(drafts.metadata(target)) };
      if (operation === 'settle-draft') {
        const value = drafts.settle(target, patch, expected, prepare);
        if (expected === 'restore' && !value) changed(target);
        return { value };
      }
      if (operation === 'consume-draft') {
        if (target?.kind !== 'composer' || !validDraftRevision(patch)) throw new Error('Invalid sent draft revision.');
        const saved = drafts.metadata(target);
        if (!saved) return { value: expected === undefined };
        if (draftRevision(saved) !== patch) return { value: false };
        prepare(target, null);
        if (expected !== undefined) drafts.hold(target, expected, patch, writeId);
        else drafts.clear(target);
        changed(target);
        return { value: true };
      }
      if (operation === 'move-draft') {
        if (expected !== undefined && !validDraftRevision(expected)) throw new Error('Invalid source draft revision.');
        const value = drafts.move(target, patch, expected, prepare);
        if (value !== null) { changed(patch); changed(target); }
        return { value };
      }
      if (operation === 'save-new-prompt') {
        const { nextTarget } = drafts.newChatDrafts(target, { reserved: promptReserved, onError });
        if (drafts.metadata(nextTarget)) throw new Error('The new draft slot is already in use.');
        drafts.save(nextTarget, patch, prepare);
        changed(nextTarget, true);
        return { value: { target: nextTarget, revision } };
      }
      if (operation === 'save-draft-if-empty') {
        if (target?.kind !== 'composer' || !target.threadId) throw new Error('Invalid recovery draft target.');
        if (drafts.metadata(target)) return { value: null };
        drafts.save(target, patch, prepare);
        changed(target, true);
        return { value: revision };
      }
      if (deferred || writeId !== undefined) {
        if (!(operation === 'save-draft' || operation === 'clear-draft' && !deferred) ||
            !['composer', 'edit-message'].includes(target?.kind) || typeof writeId !== 'string' || !/^[a-f0-9-]{36}$/.test(writeId)) throw new Error('Invalid draft write.');
        const key = draftKey(target);
        if (!autosaves.has(event.sender)) autosaves.set(event.sender, { cancelled: new Set(), last: new Map() });
        const writes = autosaves.get(event.sender);
        const last = writes.last.get(target.kind);
        if (deferred) {
          if (writes.cancelled.delete(writeId)) return { value: false };
          write = { id: writeId, key };
          writes.last.set(target.kind, write);
        } else if (last?.id === writeId && last.key === key) {
          expected = last.expected ?? expected;
          writes.last.delete(target.kind);
        } else {
          // A forced save or clear can arrive before the pending asynchronous write.
          writes.cancelled.add(writeId);
        }
      }
      if (['save-draft', 'clear-draft'].includes(operation) && expected !== undefined) {
        if (!expected || typeof expected !== 'object' || Array.isArray(expected) || Object.keys(expected).some(key => !draftBaselineFields.includes(key)) || !Object.hasOwn(expected, 'text')) throw new Error('Invalid editor draft baseline.');
        for (const [key, value] of Object.entries(expected)) {
          if (value === null) continue;
          const valid = key === 'hours' || key === 'repeatHours' ? hours.has(value) : typeof value === (reasoningFlags.includes(key) ? 'boolean' : 'string');
          if (!valid) throw new Error('Invalid editor draft baseline.');
        }
        const previous = drafts.metadata(target);
        stale = Object.entries(expected).some(([key, value]) => {
          if (key === 'effort' && expected.inheritEffort === true && previous?.inheritEffort === true) return false;
          const saved = previous?.[key] ?? null;
          return reasoningFlags.includes(key) ? (saved === true) !== (value === true) : saved !== value;
        });
      }
      if (operation === 'read-draft') {
        if (patch === 'new-chat' || patch === 'new-chat-preview' || patch === 'choose-provider') {
          const { target: active } = drafts.newChatDrafts(target, { reserved: promptReserved, onError, activeOnly: true });
          const draft = patch === 'choose-provider' ? drafts.metadata(active) : drafts.read(active);
          if (patch === 'new-chat') drafts.remember(active);
          return { value: { target: active, draft } };
        }
        value = drafts.read(target);
        if (target.kind === 'composer' && patch !== 'preview') drafts.remember(target);
        if (patch === 'with-pending') value = { draft: value, turns: drafts.pendingTurns(target) };
      }
      else if (operation === 'save-draft') {
        const saved = drafts.save(target, patch, prepare);
        changed(target);
        if (deferred && write && expected) write.expected = Object.fromEntries(Object.keys(expected).map(key => [key, saved?.[key] ?? null]));
        value = true;
      }
      else if (operation === 'clear-draft') {
        drafts.clear(target, prepare);
        changed(target);
        if (target.kind !== 'composer') drafts.remember({ ...target, kind: 'composer', itemId: null });
      }
      else value = drafts.last(target);
      return operation === 'save-draft' ? { value, revision } : { value };
    } catch (error) { onError(error); return { error: error.message }; }
  };
  for (const operation of ['read-draft', 'draft-revision', 'save-draft', 'clear-draft', 'consume-draft', 'settle-draft', 'last-draft', 'move-draft', 'save-draft-if-empty', 'save-new-prompt']) ipcMain.on(operation, (event, ...args) => {
    event.returnValue = request(operation, event, ...args);
  });
  ipcMain.handle('autosave-draft', (event, target, patch, expected, writeId) => request('save-draft', event, target, patch, expected, writeId, true));
  ipcMain.handle('draft-indicators', (event, machine, ids) => {
    checkSender(event);
    if (typeof machine !== 'string' || !machine.startsWith('access:') || machine.length > 500 || !Array.isArray(ids)
        || ids.some(id => typeof id !== 'string' || !id || id.length > 200)) throw new Error('Invalid draft indicators.');
    return drafts.indicators(machine, ids, onError);
  });
  return function retryDraftCaptures() {
    if (drafts.unreadableCaptures.size) drafts.recoverCaptures();
    for (const [key, pending] of pendingCaptures) {
      if (pending.namespace !== namespace()) continue;
      try {
        if (!canCapture()) return;
        if (drafts.matchesCapture(pending)) capture(pending.target, pending.stale);
        drafts.finishCapture(key);
      } catch (error) { onError(error); }
    }
  };
}

module.exports = { DraftStore, draftKey, registerDraftIpc, transferRevision };
