const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function validate(queue) {
  if (!queue || typeof queue.machine !== 'string' || !queue.machine.startsWith('access:') || queue.machine.length > 500 || typeof queue.thread?.id !== 'string' || !queue.thread.id || queue.thread.id.length > 200 || typeof queue.thread.cwd !== 'string' || queue.key !== queue.machine + ':' + queue.thread.id || !Array.isArray(queue.messages) || queue.messages.some(message => !message || message.machine !== queue.machine || message.thread?.id !== queue.thread.id || typeof message.text !== 'string' || !Array.isArray(message.images) || !Array.isArray(message.input) || !['read-only', 'workspace-write', 'danger-full-access'].includes(message.access?.sandbox) || !['never', 'on-request'].includes(message.access?.approvalPolicy))) throw new Error('Invalid saved message queue.');
  for (const message of queue.messages) {
    if (message.workflowShortcut === undefined) continue;
    if (!message.workflowShortcut?.workflow || message.scheduleHours || message.review || message.input.length || message.images.length) throw new Error('Invalid queued workflow.');
    require('./preferences.cjs').normalizeShortcuts([message.workflowShortcut]);
  }
}

class QueueStore {
  constructor(directory) { this.directory = directory; this.messageCounts = new Map(); }

  file(key) { return path.join(this.directory, createHash('sha256').update(key).digest('hex') + '.json'); }

  hasMessages(key) {
    try {
      const file = this.file(key);
      const stat = fs.statSync(file);
      const cached = this.messageCounts.get(key);
      if (cached && cached.stat.ino === stat.ino && cached.stat.size === stat.size && cached.stat.mtimeMs === stat.mtimeMs && cached.stat.ctimeMs === stat.ctimeMs) return cached.hasMessages;
      const queue = JSON.parse(fs.readFileSync(file, 'utf8')); validate(queue);
      if (queue.version !== 1 || queue.key !== key) throw new Error('Invalid saved message queue.');
      const hasMessages = queue.messages.length > 0;
      this.messageCounts.set(key, { stat, hasMessages });
      return hasMessages;
    } catch (error) {
      this.messageCounts.delete(key);
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }

  list(onError) {
    let files;
    try { files = fs.readdirSync(this.directory); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return files.filter(file => file.endsWith('.json')).map(file => {
      try {
        return this.parseEntry(file, fs.readFileSync(path.join(this.directory, file), 'utf8'), queue => {
          try { this.save(queue); } catch (error) { onError?.(error); }
        });
      }
      catch (error) {
        if (!onError || error.code) throw error;
        onError(error);
        return null;
      }
    }).filter(Boolean);
  }

  parseEntry(file, text, migrate) {
    const queue = JSON.parse(text);
    validate(queue);
    if (queue.version !== 1 || path.basename(this.file(queue.key)) !== file) throw new Error('Invalid saved message queue.');
    const needsMigration = queue.messages.some(message => message.workflowShortcut?.workflow.maxIterations > 10);
    for (const message of queue.messages) {
      if (message.workflowShortcut) message.workflowShortcut = require('./preferences.cjs').restoredShortcut(message.workflowShortcut);
    }
    if (needsMigration) migrate?.(queue);
    return { ...queue, paused: true };
  }

  save(queue) {
    validate(queue);
    const file = this.file(queue.key);
    if (!queue.messages.length) {
      try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      this.messageCounts.delete(queue.key);
      return;
    }
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const messages = queue.messages.map(message => message.workflowShortcut
      ? { ...message, workflowShortcut: require('./preferences.cjs').storedShortcut(message.workflowShortcut) } : message);
    const data = { version: 1, key: queue.key, machine: queue.machine, thread: queue.thread, messages, paused: Boolean(queue.paused) };
    fs.writeFileSync(file + '.tmp', JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
    this.messageCounts.delete(queue.key);
    try { this.messageCounts.set(queue.key, { stat: fs.statSync(file), hasMessages: true }); } catch {}
  }
}

module.exports = { QueueStore, validateQueue: validate };
