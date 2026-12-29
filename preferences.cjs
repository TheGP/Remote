const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { hash, stateKey, validMessagePinOrder } = require('./sync-state.cjs');
const { validResponseRules } = require('./workflow-rules.js');

const themes = new Set(['system', 'light', 'dark', 'purple', 'claude-code', 'nord', 'midnight']);
const fileOpeners = new Set(['vscode', 'antigravity', 'gitferry', 'reveal']);
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 200;
const validConversationState = data => data && Array.isArray(data.unread) && data.unread.every(validId) && data.completions && typeof data.completions === 'object' && !Array.isArray(data.completions) && Object.entries(data.completions).every(([id, status]) => validId(id) && ['completed', 'failed', 'interrupted'].includes(status));
const validActiveRuns = values => values && typeof values === 'object' && !Array.isArray(values) && Object.entries(values).every(([machine, runs]) => machine.startsWith('access:') && machine.length <= 300 && runs && typeof runs === 'object' && !Array.isArray(runs) && Object.entries(runs).every(([id, run]) => validPinId(id) && validId(run?.turnId) && typeof run.provider === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(run?.provider)));
const validOrders = orders => orders && typeof orders === 'object' && !Array.isArray(orders) && Object.entries(orders).every(([projectId, ids]) => validId(projectId) && Array.isArray(ids) && ids.every(validId));
const validCutoff = value => Number.isSafeInteger(value) && value >= 0;
const validVolume = value => Number.isInteger(value) && value >= 0 && value <= 100;
const validPinId = id => validId(id) && !['__proto__', 'constructor', 'prototype'].includes(id);
const validNote = text => typeof text === 'string' && text.length <= 4000 && !text.includes('\0');
const validNotes = notes => notes && typeof notes === 'object' && !Array.isArray(notes) && Object.entries(notes).every(([id, text]) => validPinId(id) && validNote(text) && text.trim());
const validMessagePin = pin => pin && validPinId(pin.itemId) && validId(pin.turnId) && typeof pin.preview === 'string' && pin.preview.length > 0 && pin.preview.length <= 200 && (pin.pinId === undefined || validId(pin.pinId));
const validCutoffs = values => values && typeof values === 'object' && !Array.isArray(values) && Object.entries(values).every(([projectId, cutoff]) => validId(projectId) && validCutoff(cutoff));
const validPrompt = text => typeof text === 'string' && text.trim() && text.length <= 20000;
function validShortcut(value) {
  if (!validId(value?.id) || typeof value.label !== 'string' || !value.label.trim() || value.label.length > 32 || !validPrompt(value.prompt)) return false;
  if (value.workflow === undefined) return value.mode === undefined || ['send', 'fill'].includes(value.mode);
  // Older clients can safely fill the check prompt without starting automation.
  const flow = value.workflow;
  return value.mode === 'fill' && typeof flow?.condition === 'string' && flow.condition.trim() && flow.condition.length <= 2000 &&
    (flow.usePreviousReply === undefined || typeof flow.usePreviousReply === 'boolean') &&
    (!flow.usePreviousReply || validPrompt(flow.previousReplyPrompt)) &&
    (flow.responseRules === undefined || validResponseRules(flow.responseRules)) &&
    [flow.previousReplyPrompt, flow.evaluationPrompt].every(text => text === undefined || validPrompt(text) && text.length <= 4000) &&
    Number.isInteger(flow.maxIterations) && flow.maxIterations >= 1 && flow.maxIterations <= 10 &&
    Array.isArray(flow.steps) && flow.steps.length >= 1 && flow.steps.length <= 10 && flow.steps.every(validPrompt);
}
const validShortcuts = values => Array.isArray(values) && values.length <= 50 && new Set(values.map(value => value?.id)).size === values.length && values.every(validShortcut);
const messagePinLimit = 50;
const messagePinSource = (pin, namespace) => ({ namespace, pinId: pin.pinId ?? null, pinOrder: pin.pinOrder ?? null });
function messagePinValue(value, pinId, pinOrder) {
  return { itemId: value.itemId, turnId: value.turnId, preview: value.preview, ...(pinId === undefined ? {} : { pinId }), ...(pinOrder === undefined ? {} : { pinOrder }) };
}
function syncedMessagePin(value, previous) {
  const pinId = value.pinId ?? previous?.pinId;
  const order = validMessagePinOrder(value.pinOrder) ? value.pinOrder : undefined;
  const pinOrder = order ?? (previous?.pinId === pinId ? previous?.pinOrder : undefined);
  return messagePinValue(value, pinId, pinOrder);
}
function normalizeShortcuts(values) {
  if (!validShortcuts(values)) throw new Error('Invalid prompt shortcuts.');
  const shortcuts = values.map(({ id, label, prompt, mode, workflow }) => ({
    id, label: label.trim(), prompt, ...(mode === undefined ? {} : { mode }),
    ...(workflow && { workflow: {
      condition: workflow.condition.trim(), steps: [...workflow.steps], maxIterations: workflow.maxIterations,
      ...(workflow.usePreviousReply !== undefined && { usePreviousReply: workflow.usePreviousReply }),
      ...(workflow.previousReplyPrompt && { previousReplyPrompt: workflow.previousReplyPrompt.trim() }),
      ...(workflow.evaluationPrompt && { evaluationPrompt: workflow.evaluationPrompt.trim() }),
      ...(workflow.responseRules && { responseRules: structuredClone(workflow.responseRules) })
    } })
  }));
  if (Buffer.byteLength(JSON.stringify(shortcuts)) > 1024 * 1024) throw new Error('Keep saved shortcuts within 1 MiB for sync.');
  return shortcuts;
}
function shortcutFile(values) {
  const shortcuts = normalizeShortcuts(values).map(({ id, ...shortcut }) => shortcut);
  if (!shortcuts.length) throw new Error('Select at least one shortcut.');
  return JSON.stringify({ version: 1, shortcuts }, null, 2) + '\n';
}
function parseShortcutFile(text, existing) {
  let file;
  try { file = JSON.parse(text); } catch { throw new Error('Choose a valid JSON shortcut file.'); }
  if (file?.version !== 1 || !Array.isArray(file.shortcuts) || !file.shortcuts.length || file.shortcuts.length > 50) {
    throw new Error('Choose a Remote Codex shortcut file with 1–50 shortcuts.');
  }
  const incoming = normalizeShortcuts(file.shortcuts.map(item => ({
    id: randomUUID(), label: item?.label, prompt: item?.prompt, mode: item?.mode, workflow: item?.workflow
  })));
  const known = normalizeShortcuts(existing).map(({ id, mode = 'send', ...rest }) => ({ mode, ...rest }));
  return incoming.filter(({ id, mode = 'send', ...rest }) => {
    const value = { mode, ...rest };
    if (known.some(item => isDeepStrictEqual(item, value))) return false;
    known.push(value);
    return true;
  });
}
function reorderShortcuts(shortcuts, move) {
  if (!move || !validId(move.id) || !validId(move.targetId) || move.id === move.targetId || typeof move.after !== 'boolean') throw new Error('Invalid shortcut move.');
  const from = shortcuts.findIndex(shortcut => shortcut.id === move.id);
  const target = shortcuts.findIndex(shortcut => shortcut.id === move.targetId);
  if (from < 0 || target < 0) return shortcuts;
  const to = target - Number(from < target) + Number(move.after);
  if (from === to) return shortcuts;
  const reordered = shortcuts.slice();
  const [shortcut] = reordered.splice(from, 1);
  reordered.splice(to, 0, shortcut);
  return reordered;
}
function validateMessagePin(value) {
  if (typeof value?.machine !== 'string' || !value.machine.startsWith('access:') || value.machine.length > 300 || !validPinId(value.threadId) || !validPinId(value.itemId) || typeof value.pinned !== 'boolean' || value.pinned && (!validMessagePin(value) || !validMessagePinOrder(value.pinOrder))) throw new Error('Invalid message pin.');
}
function repairSavedMessagePins(threads) {
  if (!threads || typeof threads !== 'object' || Array.isArray(threads)) return false;
  for (const [threadId, pins] of Object.entries(threads)) {
    if (!validPinId(threadId) || !Array.isArray(pins)) return false;
    const itemIds = new Set();
    for (const pin of pins) {
      if (!validMessagePin(pin) || itemIds.has(pin.itemId)) return false;
      itemIds.add(pin.itemId);
      if (!validMessagePinOrder(pin.pinOrder)) delete pin.pinOrder;
    }
  }
  return true;
}
function insertMessagePin(pins, pin, preceding = []) {
  const before = pin.pinOrder === undefined ? -1 : pins.findIndex(item => item.pinOrder > pin.pinOrder);
  pins.splice(before === -1 ? pins.length : before, 0, ...preceding, pin);
}

function mergeMessagePins(data) {
  if (!data.messagePinOverflow) return data;
  const { messagePinOverflow, ...next } = data;
  const messagePins = { ...next.messagePins };
  for (const [machine, hidden] of Object.entries(messagePinOverflow)) {
    const threads = messagePins[machine] = { ...messagePins[machine] };
    for (const [threadId, overflow] of Object.entries(hidden)) {
      const visible = threads[threadId] || [], visibleIds = new Set(visible.map(pin => pin.itemId));
      const merged = overflow.filter(pin => !visibleIds.has(pin.itemId));
      let unranked = [];
      for (const pin of visible) {
        if (pin.pinOrder === undefined) unranked.push(pin);
        else { insertMessagePin(merged, pin, unranked); unranked = []; }
      }
      merged.push(...unranked);
      if (merged.length) threads[threadId] = merged;
      else delete threads[threadId];
    }
  }
  return { ...next, messagePins };
}

function splitMessagePins(data) {
  let visible = data.messagePins;
  const messagePinOverflow = {};
  for (const [machine, threads] of Object.entries(data.messagePins || {})) for (const [threadId, pins] of Object.entries(threads)) {
    if (pins.length <= messagePinLimit) continue;
    if (visible === data.messagePins) visible = { ...visible };
    if (visible[machine] === threads) visible[machine] = { ...threads };
    visible[machine][threadId] = pins.slice(-messagePinLimit);
    (messagePinOverflow[machine] ||= {})[threadId] = pins.slice(0, -messagePinLimit);
  }
  // Keep the newest fifty visible to older versions, with older bookmarks stored separately.
  return visible === data.messagePins ? data : { ...data, messagePins: visible, messagePinOverflow };
}

class PreferencesStore {
  constructor(file) { this.file = file; this.finishedRuns = new Set(); }

  read() { return mergeMessagePins(this.readDisk()); }

  readForList() {
    const stat = fs.statSync(this.file, { throwIfNoEntry: false });
    const stamp = stat ? JSON.stringify([stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]) : null;
    if (!this.listPreferences || this.listPreferences.stamp !== stamp) this.listPreferences = { stamp, value: this.read() };
    return this.listPreferences.value;
  }

  readDisk() {
    let data;
    try { data = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (error) {
      if (error.code === 'ENOENT') return { theme: 'system', startupProjects: {} };
      throw error;
    }
    if (!themes.has(data?.theme) || !data.startupProjects || typeof data.startupProjects !== 'object' || Array.isArray(data.startupProjects) || Object.entries(data.startupProjects).some(([machine, id]) => !machine.startsWith('access:') || typeof id !== 'string' || !id)) throw new Error('Invalid app preferences.');
    if (data.conversationStates !== undefined && (!data.conversationStates || typeof data.conversationStates !== 'object' || Array.isArray(data.conversationStates) || Object.entries(data.conversationStates).some(([machine, value]) => !machine.startsWith('access:') || !validConversationState(value)))) throw new Error('Invalid saved conversation markers.');
    if (data.activeRuns !== undefined && !validActiveRuns(data.activeRuns)) throw new Error('Invalid saved active runs.');
    if (data.conversationNotes !== undefined && (!data.conversationNotes || typeof data.conversationNotes !== 'object' || Array.isArray(data.conversationNotes) || Object.entries(data.conversationNotes).some(([machine, notes]) => !machine.startsWith('access:') || !validNotes(notes)))) throw new Error('Invalid saved conversation notes.');
    if (data.finishedThreads !== undefined && (!data.finishedThreads || typeof data.finishedThreads !== 'object' || Array.isArray(data.finishedThreads) || Object.entries(data.finishedThreads).some(([machine, ids]) => !machine.startsWith('access:') || !Array.isArray(ids) || !ids.every(validId)))) throw new Error('Invalid saved finished conversations.');
    if (data.archivedThreads !== undefined && (!data.archivedThreads || typeof data.archivedThreads !== 'object' || Array.isArray(data.archivedThreads) || Object.entries(data.archivedThreads).some(([machine, ids]) => !machine.startsWith('access:') || !Array.isArray(ids) || !ids.every(validPinId)))) throw new Error('Invalid saved archived conversations.');
    if (data.threadOrders !== undefined && (!data.threadOrders || typeof data.threadOrders !== 'object' || Array.isArray(data.threadOrders) || Object.entries(data.threadOrders).some(([machine, value]) => !machine.startsWith('access:') || !validOrders(value)))) throw new Error('Invalid saved conversation order.');
    if (data.threadOrderCutoffs !== undefined && (!data.threadOrderCutoffs || typeof data.threadOrderCutoffs !== 'object' || Array.isArray(data.threadOrderCutoffs) || Object.entries(data.threadOrderCutoffs).some(([machine, value]) => !machine.startsWith('access:') || !validCutoffs(value)))) throw new Error('Invalid saved conversation cutoff.');
    if (data.fileOpener !== undefined && !fileOpeners.has(data.fileOpener)) throw new Error('Invalid saved file opener.');
    if (data.shortcuts !== undefined && !validShortcuts(data.shortcuts)) throw new Error('Invalid saved prompt shortcuts.');
    if (data.completionSound !== undefined && typeof data.completionSound !== 'boolean') throw new Error('Invalid completion sound preference.');
    if (data.skipTestDiffs !== undefined && typeof data.skipTestDiffs !== 'boolean') throw new Error('Invalid test diff preference.');
    if (data.completionVolume !== undefined && !validVolume(data.completionVolume)) throw new Error('Invalid completion volume.');
    if (data.historySyncMinutes !== undefined && ![0, 10].includes(data.historySyncMinutes)) throw new Error('Invalid history sync interval.');
    for (const field of ['messagePins', 'messagePinOverflow']) if (data[field] !== undefined && (!data[field] || typeof data[field] !== 'object' || Array.isArray(data[field]) || Object.entries(data[field]).some(([machine, threads]) => !machine.startsWith('access:') || !repairSavedMessagePins(threads)))) throw new Error('Invalid saved message pins.');
    return data;
  }

  recordRun(machine, threadId, turnId, provider = 'codex') {
    if (typeof machine !== 'string' || !validPinId(threadId) || !validId(turnId) || !validActiveRuns({ [machine]: { [threadId]: { turnId, provider } } })) throw new Error('Invalid active run.');
    const key = JSON.stringify([machine, provider, threadId, turnId]);
    if (this.finishedRuns.has(key)) return false;
    const next = this.read(), previous = next.activeRuns?.[machine]?.[threadId];
    if (previous?.turnId === turnId && previous.provider === provider) return false;
    next.activeRuns = { ...next.activeRuns, [machine]: { ...next.activeRuns?.[machine], [threadId]: { turnId, provider } } };
    if (next.conversationStates?.[machine]) delete next.conversationStates[machine].completions[threadId];
    this.write(next); return true;
  }

  archiveThread(machine, threadId, archived = true) {
    const next = this.read();
    return this.markArchived(next, machine, threadId, archived) ? this.write(next) : next;
  }

  markArchived(next, machine, threadId, archived = true) {
    if (typeof machine !== 'string' || !machine.startsWith('access:') || machine.length > 300 || !validPinId(threadId)) throw new Error('Invalid archived conversation.');
    const ids = next.archivedThreads?.[machine] || [];
    if (ids.includes(threadId) === archived) return false;
    next.archivedThreads = { ...next.archivedThreads, [machine]: archived ? [...ids, threadId] : ids.filter(id => id !== threadId) };
    return true;
  }

  finishRun(machine, threadId, turnId, provider = 'codex') {
    if (typeof machine !== 'string' || !validPinId(threadId) || !validId(turnId) || !validActiveRuns({ [machine]: { [threadId]: { turnId, provider } } })) throw new Error('Invalid active run.');
    const key = JSON.stringify([machine, provider, threadId, turnId]);
    this.finishedRuns.add(key);
    if (this.finishedRuns.size > 1000) this.finishedRuns.delete(this.finishedRuns.values().next().value);
    const next = this.read(), run = next.activeRuns?.[machine]?.[threadId];
    if (!run || run.turnId !== turnId || run.provider !== provider) return false;
    delete next.activeRuns[machine][threadId];
    if (!Object.keys(next.activeRuns[machine]).length) delete next.activeRuns[machine];
    if (!Object.keys(next.activeRuns).length) delete next.activeRuns;
    this.write(next); return true;
  }

  recoverInterruptedRuns() {
    const stored = this.readDisk(), next = mergeMessagePins(stored), recovered = [];
    const compatible = splitMessagePins(next);
    const migratePins = !isDeepStrictEqual(stored.messagePins, compatible.messagePins) || !isDeepStrictEqual(stored.messagePinOverflow, compatible.messagePinOverflow);
    for (const [machine, runs] of Object.entries(next.activeRuns || {})) for (const [threadId, run] of Object.entries(runs)) {
      next.conversationStates ||= {};
      const markers = next.conversationStates[machine] ||= { unread: [], completions: {} };
      markers.completions[threadId] = 'interrupted';
      recovered.push({ machine, threadId, ...run });
    }
    if (recovered.length) delete next.activeRuns;
    if (recovered.length || migratePins) this.write(next);
    return recovered;
  }

  write(next, beforeCommit) {
    const temporary = this.file + '.tmp';
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    try {
      fs.writeFileSync(temporary, JSON.stringify(splitMessagePins(next), null, 2), { mode: 0o600 });
      beforeCommit?.(next);
      fs.renameSync(temporary, this.file);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      throw error;
    }
    return next;
  }

  moveShortcut(move, beforeCommit, result = this.read()) {
    const shortcuts = result.shortcuts ?? [];
    const reordered = reorderShortcuts(shortcuts, move);
    if (reordered === shortcuts) return result;
    return this.writeShortcuts({ ...result, shortcuts: reordered }, beforeCommit);
  }

  writeShortcuts(next, beforeCommit) {
    let queued = false;
    try { return this.write(next, value => { queued = beforeCommit?.(value) === true; }); }
    catch (error) { if (!queued) throw error; return next; }
  }

  batch(callback) {
    const original = this.read(), next = structuredClone(original);
    callback({
      read: () => next,
      update: (patch, options) => this.applyPatch(next, patch, options),
      saveMessagePinSource: (key, source) => { (next.messagePinSources ||= {})[key] = source; },
      archiveThread: (machine, id, archived) => this.markArchived(next, machine, id, archived)
    }, original);
    if (!isDeepStrictEqual(original, next)) this.write(next);
  }

  update(patch, options, saved = this.read()) {
    return this.write(this.applyPatch(saved, patch, options));
  }

  setZCodeAutoReset(machine, value) {
    if (typeof machine !== 'string' || !machine.startsWith('access:')) throw new Error('Invalid reset connection.');
    const next = this.read();
    next.zcodeAutoReset = { ...next.zcodeAutoReset, [machine]: value };
    this.write(next);
  }

  saveMessagePinSource(key, source, saved = this.read()) {
    if (isDeepStrictEqual(saved.messagePinSources?.[key], source)) return;
    (saved.messagePinSources ||= {})[key] = source;
    this.write(saved);
  }

  applyPatch(next, patch, { fromSync = false, messagePinNamespace } = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length || Object.keys(patch).some(key => !['theme', 'startupProject', 'conversationState', 'threadOrder', 'fileOpener', 'shortcuts', 'completionSound', 'completionVolume', 'historySyncMinutes', 'messagePin', 'skipTestDiffs', 'finishedThread', 'conversationNote'].includes(key))) throw new Error('Invalid preferences change.');
    if ('conversationNote' in patch) {
      const value = patch.conversationNote;
      if (typeof value?.machine !== 'string' || !value.machine.startsWith('access:') || value.machine.length > 300 || !validPinId(value.threadId) || !validNote(value.text) || value.expected !== undefined && !validNote(value.expected)) throw new Error('Invalid conversation note.');
      const notes = { ...next.conversationNotes?.[value.machine] };
      const text = value.text.trim();
      if (text) notes[value.threadId] = text; else delete notes[value.threadId];
      next.conversationNotes = { ...next.conversationNotes, [value.machine]: notes };
    }
    if ('finishedThread' in patch) {
      const value = patch.finishedThread;
      if (typeof value?.machine !== 'string' || !value.machine.startsWith('access:') || value.machine.length > 300 || !validId(value.threadId) || typeof value.finished !== 'boolean') throw new Error('Invalid finished conversation.');
      const ids = new Set(next.finishedThreads?.[value.machine] || []);
      if (value.finished) ids.add(value.threadId); else ids.delete(value.threadId);
      next.finishedThreads = { ...next.finishedThreads, [value.machine]: [...ids] };
    }
    if ('messagePin' in patch) {
      const value = patch.messagePin;
      validateMessagePin(value);
      next.messagePins ||= {};
      const threads = next.messagePins[value.machine] || {};
      const pins = [...(threads[value.threadId] || [])];
      const index = pins.findIndex(pin => pin.itemId === value.itemId);
      if (value.pinned) {
        const previous = pins[index];
        let pin;
        if (fromSync) pin = syncedMessagePin(value, previous);
        else {
          const pinId = previous ? previous.pinId : randomUUID();
          let pinOrder = previous?.pinOrder;
          if (!previous) {
            const latest = pins.findLast(pin => pin.pinOrder !== undefined)?.pinOrder ?? 0;
            pinOrder = Math.max(Date.now(), Math.min(latest, Number.MAX_SAFE_INTEGER - 1) + 1);
          }
          pin = messagePinValue(value, pinId, pinOrder);
        }
        if (previous && previous.pinId === pin.pinId && previous.pinOrder === pin.pinOrder) pins[index] = pin;
        else {
          if (previous) pins.splice(index, 1);
          insertMessagePin(pins, pin);
        }
      } else if (index >= 0) pins.splice(index, 1);
      if (!fromSync && value.pinned && index < 0 && pins.length > messagePinLimit) throw new Error('Pin up to 50 messages per conversation.');
      next.messagePins[value.machine] = { ...threads, [value.threadId]: pins };
      if (!pins.length) delete next.messagePins[value.machine][value.threadId];
      if (messagePinNamespace !== undefined) {
        const key = stateKey('messagePin', value.machine, JSON.stringify([value.threadId, value.itemId]));
        const pin = value.pinned ? pins.find(pin => pin.itemId === value.itemId) : null;
        if (pin) (next.messagePinSources ||= {})[key] = messagePinSource(pin, hash(messagePinNamespace));
        else if (next.messagePinSources) delete next.messagePinSources[key];
        if (!fromSync) next.messagePinChanges = { ...next.messagePinChanges, [key]: { namespace: messagePinNamespace, opId: randomUUID(), value: pin } };
      }
    }
    if ('completionSound' in patch) {
      if (typeof patch.completionSound !== 'boolean') throw new Error('Invalid completion sound preference.');
      next.completionSound = patch.completionSound;
    }
    if ('skipTestDiffs' in patch) {
      if (typeof patch.skipTestDiffs !== 'boolean') throw new Error('Invalid test diff preference.');
      next.skipTestDiffs = patch.skipTestDiffs;
    }
    if ('completionVolume' in patch) {
      if (!validVolume(patch.completionVolume)) throw new Error('Invalid completion volume.');
      next.completionVolume = patch.completionVolume;
    }
    if ('historySyncMinutes' in patch) {
      if (![0, 10].includes(patch.historySyncMinutes)) throw new Error('Invalid history sync interval.');
      next.historySyncMinutes = patch.historySyncMinutes;
    }
    if ('shortcuts' in patch) {
      next.shortcuts = normalizeShortcuts(patch.shortcuts);
    }
    if ('fileOpener' in patch) {
      if (!fileOpeners.has(patch.fileOpener)) throw new Error('Unknown file opener.');
      next.fileOpener = patch.fileOpener;
    }
    if ('theme' in patch) {
      if (!themes.has(patch.theme)) throw new Error('Unknown theme.');
      next.theme = patch.theme;
    }
    if ('startupProject' in patch) {
      const { machine, projectId } = patch.startupProject || {};
      if (typeof machine !== 'string' || !machine.startsWith('access:') || machine.length > 300 || projectId !== null && (typeof projectId !== 'string' || !projectId || projectId.length > 200)) throw new Error('Invalid startup project.');
      if (projectId === null) delete next.startupProjects[machine]; else next.startupProjects[machine] = projectId;
    }
    if ('conversationState' in patch) {
      const value = patch.conversationState;
      if (typeof value?.machine !== 'string' || !value.machine.startsWith('access:') || value.machine.length > 300 || !validConversationState(value)) throw new Error('Invalid conversation markers.');
      next.conversationStates ||= {};
      next.conversationStates[value.machine] = { unread: [...new Set(value.unread)], completions: { ...value.completions } };
    }
    if ('threadOrder' in patch) {
      const value = patch.threadOrder;
      if (typeof value?.machine !== 'string' || !value.machine.startsWith('access:') || value.machine.length > 300 || !validId(value.projectId) || value.ids !== undefined && (!Array.isArray(value.ids) || !value.ids.every(validId)) || value.cutoff !== undefined && !validCutoff(value.cutoff) || value.ids === undefined && value.cutoff === undefined) throw new Error('Invalid conversation order.');
      if (value.ids !== undefined) {
        next.threadOrders ||= {};
        next.threadOrders[value.machine] = { ...next.threadOrders[value.machine], [value.projectId]: [...new Set(value.ids)] };
      }
      if (value.cutoff !== undefined) {
        next.threadOrderCutoffs ||= {};
        const previous = next.threadOrderCutoffs[value.machine]?.[value.projectId];
        next.threadOrderCutoffs[value.machine] = { ...next.threadOrderCutoffs[value.machine], [value.projectId]: value.ids === undefined && previous !== undefined ? previous : value.cutoff };
      }
    }
    return next;
  }
}

module.exports = { PreferencesStore, normalizeShortcuts, shortcutFile, parseShortcutFile, reorderShortcuts, validateMessagePin, messagePinSource, syncedMessagePin };
