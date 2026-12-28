const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { normalizeShortcuts } = require('./preferences.cjs');
const { defaultShortcuts } = require('./workflow-rules.js');

const text = { type: 'string', minLength: 1, maxLength: 20000 };
const fields = {
  label: { type: 'string', minLength: 1, maxLength: 32 },
  prompt: { ...text, description: 'Message to send or fill. For a workflow this is the recurring check prompt.' },
  mode: { type: 'string', enum: ['send', 'fill'], description: 'Simple shortcuts only. Defaults to send.' },
  workflow: {
    type: 'object', additionalProperties: false, required: ['condition', 'steps'],
    properties: {
      condition: { ...text, maxLength: 2000, description: 'Goal for OpenRouter to check after each reply.' },
      steps: { type: 'array', minItems: 1, maxItems: 10, items: text },
      maxIterations: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
      usePreviousReply: { type: 'boolean' },
      previousReplyPrompt: { ...text, maxLength: 4000, description: 'Required when usePreviousReply is true.' },
      evaluationPrompt: { ...text, maxLength: 4000 },
      responseRules: { type: 'object', description: 'Optional complete custom response rules as returned by list_shortcuts.' }
    }
  }
};
const id = { type: 'string', minLength: 1, maxLength: 200 };
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const tools = [
  { name: 'list_shortcuts', description: 'List Remote Codex shortcut IDs, labels and modes. Pass an ID to inspect the full prompt and workflow.', inputSchema: schema({ id }) },
  { name: 'create_shortcut', description: 'Propose a new Remote Codex shortcut or workflow for desktop approval. Does not run it.', inputSchema: schema(fields, ['label', 'prompt']) },
  { name: 'update_shortcut', description: 'Propose changes to a shortcut by ID for desktop approval. Omitted fields stay unchanged. Supply a complete workflow to replace it, or null and a mode to convert to a simple shortcut.',
    inputSchema: schema({ id, ...fields, workflow: { anyOf: [fields.workflow, { type: 'null' }] } }, ['id']) }
].map(tool => ({ ...tool, annotations: { readOnlyHint: tool.name === 'list_shortcuts', openWorldHint: false } }));

function saveShortcuts(conversations, patch, expected) {
  const preferences = conversations.preferences;
  const saved = preferences.read();
  const { shortcuts } = conversations.visiblePreferences(saved);
  const { removeWorkflowId } = patch;
  const capture = next => conversations.sync.capture('shortcuts', 'access:local', 'shortcuts', next.shortcuts, false, undefined, false, {
    localShortcutMove: true, removedWorkflowIds: removeWorkflowId ? [removeWorkflowId] : []
  });
  if (Object.hasOwn(patch, 'shortcutMove')) {
    if (Object.keys(patch).length !== 1) throw new Error('A shortcut move must be saved on its own.');
    preferences.moveShortcut(patch.shortcutMove, capture, { ...saved, shortcuts });
  } else {
    if (Object.keys(patch).some(key => !['shortcuts', 'removeWorkflowId'].includes(key))) throw new Error('Save shortcuts separately.');
    if (!isDeepStrictEqual(expected, shortcuts ?? null)) throw new Error('Shortcuts changed. Reopen the editor before saving.');
    if (removeWorkflowId !== undefined && !shortcuts?.some(item => item.id === removeWorkflowId && item.workflow)) throw new Error('This workflow changed. Reopen the shortcut editor.');
    const next = preferences.applyPatch(saved, { shortcuts: patch.shortcuts });
    preferences.writeShortcuts(next, capture);
  }
  return conversations.visiblePreferences();
}

function shortcutTools(conversations, confirm, current) {
  const check = () => { if (!current()) throw new Error('Connection changed. Reconnect before editing shortcuts.'); };
  return { tools, async call({ name, arguments: args = {} }, signal, source = 'Local agent') {
    check();
    const spec = tools.find(tool => tool.name === name)?.inputSchema;
    if (!spec || !args || typeof args !== 'object' || Array.isArray(args) ||
        Object.keys(args).some(key => !Object.hasOwn(spec.properties, key)) ||
        spec.required.some(key => !Object.hasOwn(args, key))) throw new Error('Invalid shortcut parameters.');
    const expected = conversations.visiblePreferences().shortcuts ?? null;
    const items = expected ?? defaultShortcuts;
    const before = items.find(item => item.id === args.id);
    if (args.id !== undefined && !before) throw new Error('Shortcut not found. List shortcuts again.');
    if (name === 'list_shortcuts') return before ?? items.map(({ id, label, mode, workflow }) => ({ id, label, mode: workflow ? 'workflow' : mode || 'send' }));
    if (before && Object.keys(args).length === 1) throw new Error('Supply the shortcut fields to change.');
    const next = { ...(before || { mode: 'send' }), ...args, id: before?.id ?? randomUUID() };
    if (args.workflow === null && before?.workflow && args.mode) delete next.workflow;
    if (next.workflow !== undefined) {
      if (!next.workflow || typeof next.workflow !== 'object' || Array.isArray(next.workflow) || args.mode !== undefined && args.mode !== 'fill' ||
          Object.keys(next.workflow).some(key => !Object.hasOwn(fields.workflow.properties, key))) throw new Error('Invalid workflow parameters.');
      next.mode = 'fill';
      next.workflow = { maxIterations: 5, ...next.workflow };
    }
    const shortcuts = normalizeShortcuts(before ? items.map(item => item === before ? next : item) : [...items, next]);
    const after = shortcuts.find(item => item.id === next.id);
    if (isDeepStrictEqual(before, after)) return { id: after.id, changed: false };
    const namespace = conversations.shared.key;
    if (!await confirm({ before, after, source }, signal)) throw new Error('Shortcut change declined or expired.');
    check();
    if (signal?.aborted || namespace !== conversations.shared.key) throw new Error('Shortcut request expired.');
    saveShortcuts(conversations, { shortcuts, ...(before?.workflow && !after.workflow && { removeWorkflowId: after.id }) }, expected);
    conversations.changed();
    return { id: after.id, label: after.label, changed: true };
  } };
}

module.exports = { shortcutTools, saveShortcuts };
