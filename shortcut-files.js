function shortcutFiles(validResponseRules, storedShortcut = item => item, isDeepStrictEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b)) {
  const validPrompt = text => typeof text === 'string' && text.trim() && text.length <= 20000;
  function validShortcut(value) {
    if (typeof value?.id !== 'string' || !value.id || value.id.length > 200 || typeof value.label !== 'string' || !value.label.trim() || value.label.length > 32 || !validPrompt(value.prompt)) return false;
    if (value.workflow === undefined) return value.mode === undefined || ['send', 'fill'].includes(value.mode);
    // Older clients can safely fill the check prompt without starting automation.
    const flow = value.workflow;
    return value.mode === 'fill' && typeof flow?.condition === 'string' && flow.condition.trim() && flow.condition.length <= 2000 &&
      (flow.usePreviousReply === undefined || typeof flow.usePreviousReply === 'boolean') &&
      (!flow.usePreviousReply || validPrompt(flow.previousReplyPrompt)) &&
      (flow.responseRules === undefined || validResponseRules(flow.responseRules)) &&
      [flow.previousReplyPrompt, flow.evaluationPrompt].every(text => text === undefined || validPrompt(text) && text.length <= 4000) &&
      Number.isInteger(flow.maxIterations) && flow.maxIterations >= 1 && flow.maxIterations <= 50 &&
      Array.isArray(flow.steps) && flow.steps.length >= 1 && flow.steps.length <= 10 && flow.steps.every(validPrompt);
  }
  const validShortcuts = values => Array.isArray(values) && values.length <= 50 && new Set(values.map(value => value?.id)).size === values.length && values.every(validShortcut);
  function restoredShortcut(item) {
    if (item?.workflow?.maxIterationsV2 === undefined) return item;
    const { maxIterationsV2, ...workflow } = item.workflow;
    if (workflow.maxIterations === 10 && Number.isInteger(maxIterationsV2) && maxIterationsV2 > 10 && maxIterationsV2 <= 50) workflow.maxIterations = maxIterationsV2;
    return { ...item, workflow };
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
    if (new TextEncoder().encode(JSON.stringify(shortcuts)).length > 1024 * 1024) throw new Error('Keep saved shortcuts within 1 MiB for sync.');
    return shortcuts;
  }
  function shortcutFile(values) {
    const shortcuts = normalizeShortcuts(values).map(({ id, ...shortcut }) => storedShortcut(shortcut));
    if (!shortcuts.length) throw new Error('Select at least one shortcut.');
    return JSON.stringify({ version: 1, shortcuts }, null, 2) + '\n';
  }
  function parseShortcutFile(text, existing) {
    let file;
    try { file = JSON.parse(text); } catch { throw new Error('Choose a valid JSON shortcut file.'); }
    if (file?.version !== 1 || !Array.isArray(file.shortcuts) || !file.shortcuts.length || file.shortcuts.length > 50) {
      throw new Error('Choose a Remote shortcut file with 1–50 shortcuts.');
    }
    const incoming = normalizeShortcuts(file.shortcuts.map(item => restoredShortcut({
      id: crypto.randomUUID(), label: item?.label, prompt: item?.prompt, mode: item?.mode, workflow: item?.workflow
    })));
    const known = normalizeShortcuts(existing).map(({ id, mode = 'send', ...rest }) => ({ mode, ...rest }));
    return incoming.filter(({ id, mode = 'send', ...rest }) => {
      const value = { mode, ...rest };
      if (known.some(item => isDeepStrictEqual(item, value))) return false;
      known.push(value);
      return true;
    });
  }
  return { validShortcuts, normalizeShortcuts, restoredShortcut, shortcutFile, parseShortcutFile };
}
if (typeof module !== 'undefined') module.exports = shortcutFiles(require('./workflow-rules.js').validResponseRules, require('./sync-state.cjs').storedShortcut, require('node:util').isDeepStrictEqual);
