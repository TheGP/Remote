function setupMachineSettings({ api, id, list, update, activate }) {
  const form = document.createElement('form');
  form.id = 'machine-settings';
  form.innerHTML = `
    <fieldset>
      <label for="machine-picker">Machine</label>
      <div class="machine-row">
        <select id="machine-picker" name="picker"></select>
        <button type="button" name="edit" class="subtle">Edit</button>
        <button type="button" name="add" class="subtle">Add machine</button>
      </div>
      <fieldset name="editor" hidden disabled>
        <label for="machine-name">Display name</label>
        <input id="machine-name" name="displayName" maxlength="80" autocomplete="off" placeholder="Use machine name">
        <fieldset name="connection">
          <label for="machine-mode">Run agents on</label>
          <select id="machine-mode" name="mode"><option value="ssh">Remote machine · SSH</option><option value="local">This machine · Local</option></select>
          <fieldset name="ssh">
            <label for="machine-host">SSH host</label>
            <input id="machine-host" name="host" required placeholder="user@hostname" autocomplete="off" spellcheck="false">
            <div class="form-row">
              <div><label for="machine-port">Port</label><input id="machine-port" name="port" type="number" min="1" max="65535" value="22" required></div>
              <div><label for="machine-cwd">Default server workspace</label><input id="machine-cwd" name="cwd" value="/root" required spellcheck="false"></div>
            </div>
            <label for="machine-key">Private key <span class="muted">optional</span></label>
            <div class="key-row"><input id="machine-key" name="key" placeholder="Use SSH agent and default keys" spellcheck="false"><button type="button" name="browse" class="subtle">Browse</button></div>
            <label class="checkbox-label"><input type="checkbox" name="sharedServer">Shared Codex server</label>
          </fieldset>
          <fieldset name="providers"><legend>Coding agents</legend></fieldset>
        </fieldset>
        <label class="checkbox-label"><input type="checkbox" name="autoConnect" checked>Connect automatically on startup</label>
        <div class="settings-actions">
          <button type="button" name="removeMachine" class="subtle">Remove machine</button>
          <button type="button" name="cancel" class="subtle">Cancel</button>
          <button type="submit" name="save" class="primary">Save</button>
        </div>
      </fieldset>
      <div role="alert"></div>
    </fieldset>`;
  document.getElementById('schedule-sharing-form').before(form);
  const fields = form.elements, error = form.querySelector('[role=alert]');
  function refresh() {
    fields.picker.replaceChildren(...list().map(machine => new Option((machine.name || machine.label) + (machine.error ? ' (unavailable)' : ''), machine.id)));
    fields.picker.value = id;
    fields.editor.hidden = fields.editor.disabled = true;
    fields.picker.disabled = fields.edit.disabled = fields.add.disabled = false;
    error.textContent = '';
  }
  function start(adding) {
    form.reset();
    fields.picker.value = id;
    error.textContent = '';
    fields.picker.disabled = fields.edit.disabled = fields.add.disabled = true;
    fields.editor.hidden = fields.editor.disabled = false;
    fields.connection.hidden = fields.connection.disabled = !adding;
    fields.removeMachine.hidden = adding || id === 'primary';
    fields.save.textContent = adding ? 'Add machine' : 'Save';
    if (adding) {
      fields.mode.onchange();
      for (const label of fields.providers.querySelectorAll('label')) label.remove();
      for (const input of document.querySelectorAll('#provider-settings input[data-provider]')) {
        const label = document.createElement('label'), toggle = document.createElement('input');
        label.className = 'checkbox-label';
        toggle.type = 'checkbox'; toggle.value = input.dataset.provider; toggle.checked = input.checked;
        label.append(toggle, input.nextElementSibling?.firstChild?.textContent || input.dataset.provider);
        fields.providers.append(label);
      }
    } else {
      const current = list().find(machine => machine.id === id);
      fields.displayName.value = current.name;
      fields.autoConnect.checked = current.autoConnect;
    }
    fields.displayName.focus();
  }
  fields.mode.onchange = () => { fields.ssh.hidden = fields.ssh.disabled = fields.mode.value !== 'ssh'; };
  fields.picker.onchange = () => {
    const selected = list().find(machine => machine.id === fields.picker.value);
    if (!selected.error) return activate(selected.id);
    fields.picker.value = id;
    if (window.confirm(selected.error + '\n\nRemove this machine from Remote? Its saved files will be kept.')) {
      save({ action: 'remove', id: selected.id });
    }
  };
  fields.edit.onclick = () => start(false);
  fields.add.onclick = () => start(true);
  fields.cancel.onclick = refresh;
  fields.browse.onclick = async () => {
    try {
      const key = await api.chooseKey();
      if (key) fields.key.value = key;
    } catch (e) { error.textContent = e.message; }
  };
  async function save(change) {
    form.firstElementChild.disabled = true;
    error.textContent = '';
    try {
      const machines = await update(change);
      if (change.action === 'remove' && change.id === id) return;
      refresh();
      if (change.action === 'add') activate(machines.at(-1).id);
    } catch (e) { error.textContent = e.message; }
    finally { form.firstElementChild.disabled = false; }
  }
  fields.removeMachine.onclick = () => {
    if (window.confirm('Remove this machine from Remote? Its files will stay on the machine.')) save({ action: 'remove', id });
  };
  form.onsubmit = event => {
    event.preventDefault();
    const profile = { name: fields.displayName.value.trim(), autoConnect: fields.autoConnect.checked };
    if (fields.connection.hidden) return save({ action: 'edit', id, ...profile });
    const providers = [...fields.providers.querySelectorAll('input')];
    if (!providers.some(toggle => toggle.checked)) { error.textContent = 'Enable at least one coding agent.'; return; }
    const options = { mode: fields.mode.value, providerOptions: Object.fromEntries(providers.map(toggle => [toggle.value, { enabled: toggle.checked }])) };
    if (options.mode === 'ssh') Object.assign(options, {
      host: fields.host.value.trim(), port: Number(fields.port.value), cwd: fields.cwd.value.trim(),
      key: fields.key.value.trim(), sharedServer: fields.sharedServer.checked
    });
    return save({ action: 'add', ...profile, options });
  };
  refresh();
  return refresh;
}
