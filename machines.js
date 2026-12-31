function machineWorkspace(initial, api) {
  const views = new Map(), frames = new Map();
  const soundClock = { lastAt: -Infinity };
  let machines = initial, active = 'primary', pendingSettings, query = '';
  const list = () => machines;
  let trail = [];
  let position = -1, blank = true, recent = [], pending, switcher;
  // On a blank screen position points to the previous chat.
  const backIndex = () => blank ? position : position - 1;
  const sameChat = (a, b) => a?.machine === b.machine && a.thread.id === b.thread.id;
  function updateHistory() {
    const view = views.get(active);
    view.back.disabled = backIndex() < 0;
    view.forward.disabled = position >= trail.length - 1;
  }
  function visit(machine) {
    if (machine !== active) return;
    const thread = views.get(machine).currentThread();
    if (!thread) {
      if (!blank) trail.splice(position + 1);
      blank = true;
    } else {
      const entry = { machine, thread };
      if (pending && sameChat(pending, entry)) position = trail.indexOf(pending);
      if (!sameChat(trail[position], entry)) {
        trail.splice(position + 1);
        trail.push(entry);
        if (trail.length > 100) trail.shift();
        position = trail.length - 1;
      }
      blank = false;
      recent = [entry, ...recent.filter(item => !sameChat(item, entry))].slice(0, 10);
    }
    pending = null;
    updateHistory();
  }
  function updateVisits(machine, ids, linkedId) {
    const matches = item => item.machine === machine && (!ids || ids.has(item.thread.id));
    if (switcher?.items.some(matches)) closeSwitcher();
    if (linkedId) {
      for (const item of [...trail, ...recent]) if (matches(item)) item.thread.id = linkedId;
      const latest = recent.find(matches);
      recent = recent.filter(item => item === latest || !matches(item));
    } else recent = recent.filter(item => !matches(item));
    const current = trail[position];
    const kept = [];
    for (const item of trail) {
      const removed = !linkedId && matches(item);
      if (!removed && !sameChat(kept.at(-1), item)) kept.push(item);
      if (item === current) {
        position = kept.length - 1;
        if (removed) blank = true;
      }
    }
    trail = kept;
    updateHistory();
  }
  async function navigate(entry, fromHistory = true) {
    const view = entry && views.get(entry.machine);
    if (!view?.canNavigate()) return;
    pending = fromHistory ? entry : null;
    activate(entry.machine, false, false);
    try { await view.openThread(entry.thread); }
    finally { if (pending === entry) pending = null; }
  }
  function closeSwitcher(commit = false) {
    if (!switcher) return;
    const { panel, items, index } = switcher;
    switcher = null;
    panel.hidePopover();
    if (commit) return navigate(items[index], false);
  }
  function navigationKey(event) {
    const view = views.get(active);
    if (event.defaultPrevented || event.isComposing) return;
    if (switcher && event.key === 'Escape') { event.preventDefault(); closeSwitcher(); return; }
    const bracket = event.metaKey && ['[', ']'].includes(event.key);
    const arrow = event.altKey && ['ArrowLeft', 'ArrowRight'].includes(event.key);
    if (!bracket && !arrow && !(event.ctrlKey && event.key === 'Tab')) return;
    if (view.window.document.querySelector('dialog[open]')) return;
    if ((bracket || arrow) && !event.shiftKey && !event.ctrlKey && !(event.altKey && event.metaKey)) {
      if (arrow && event.target.closest?.('input, textarea, [contenteditable]')) return;
      event.preventDefault();
      return navigate(trail[event.key === '[' || event.key === 'ArrowLeft' ? backIndex() : position + 1]);
    }
    if (event.key !== 'Tab' || !event.ctrlKey || event.altKey || event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();
    if (!switcher) {
      if (!recent.length || recent.length === 1 && !blank) return;
      const panel = view.window.document.getElementById('recent-chats');
      panel.replaceChildren(...recent.map(({ machine, thread }) => {
        const row = document.createElement('div'), name = document.createElement('span'), host = document.createElement('small');
        row.setAttribute('role', 'option');
        name.textContent = views.get(machine).threadTitle(thread);
        host.textContent = views.get(machine).title.textContent;
        row.append(name, host);
        return row;
      }));
      panel.showPopover();
      switcher = { panel, items: recent, index: !blank || event.shiftKey ? 0 : -1 };
    }
    const { panel, items, index } = switcher;
    switcher.index = (index + (event.shiftKey ? -1 : 1) + items.length) % items.length;
    for (const row of panel.children) row.ariaSelected = String(row === panel.children[switcher.index]);
    panel.children[switcher.index].scrollIntoView({ block: 'nearest' });
  }
  function showGroups() {
    const target = views.get('primary').list;
    const groups = [];
    for (const machine of machines) {
      const view = views.get(machine.id);
      if (!view) continue;
      view.title.textContent = machine.name || machine.label;
      selectGroup(view, machine.id);
      groups.push(view.group);
    }
    if (machines.length === 1) target.replaceChildren(...views.get('primary').nodes.values());
    else {
      for (const view of views.values()) if (!view.body.childElementCount) view.body.append(...view.nodes.values());
      target.replaceChildren(...groups);
    }
  }
  function selectGroup(view, id) {
    view.group.classList.toggle('current-machine', id === active);
    for (const [key, node] of view.nodes) node.id = id === active ? key : id + '-' + key;
  }
  // Keep the shared list mounted. A child dialog or menu must still cover it.
  function updateLayer() {
    const current = views.get(active);
    views.get('primary').list.classList.toggle('above-machine', active !== 'primary' &&
      !current.window.document.querySelector('dialog[open], #thread-menu:not([hidden]), #project-menu:not([hidden])'));
  }
  function activate(id, settings = false, record = true) {
    const next = views.get(id);
    if (!next) { if (settings) pendingSettings = id; return; }
    const previous = views.get(active);
    if (settings || previous.dialog.open) previous.dialog.close();
    if (active !== id) {
      const old = active;
      active = id;
      if (old !== 'primary') frames.get(old).inert = true;
      if (id !== 'primary') frames.get(id).inert = false;
      for (const element of document.querySelectorAll('body > main, .sidebar > :not(#conversation-list)')) element.inert = active !== 'primary';
      selectGroup(previous, old);
      selectGroup(next, id);
      updateLayer();
      next.focus();
      if (record) visit(id);
      else updateHistory();
    }
    if (settings) next.openSettings();
    if (!next.approval.hidden) {
      next.approval.hidden = true;
      next.shortcutDialog.showModal();
    }
  }
  function syncFrames() {
    for (const [id, frame] of frames) if (!machines.some(entry => entry.id === id)) {
      if (active === id) activate('primary');
      views.get(id)?.observer?.disconnect();
      updateVisits(id);
      views.get(id)?.dispose();
      frame.remove();
      views.delete(id); frames.delete(id);
    }
    for (const { id, name, label, error } of machines) {
      if (error || id === 'primary' || frames.has(id)) continue;
      const frame = document.createElement('iframe');
      frame.className = 'machine-frame'; frame.title = name || label;
      frame.dataset.machine = id; frame.inert = true;
      frames.set(id, frame);
      frame.src = 'index.html';
      document.body.append(frame);
    }
    showGroups();
  }
  async function update(change) {
    if (change.action === 'remove') views.get(change.id)?.prepareRemoval();
    machines = await api.updateMachine(change);
    syncFrames();
    return machines;
  }
  function register(id, view) {
    if (id !== 'primary' && frames.get(id)?.contentWindow !== view.window) throw new Error('Unknown machine window.');
    const group = document.createElement('section'), body = document.createElement('div');
    const header = document.createElement('div'), title = document.createElement('button');
    const toggle = document.createElement('button'), dot = document.createElement('span');
    group.className = 'machine-group'; group.dataset.machine = id;
    header.className = 'machine-heading'; dot.className = 'dot';
    toggle.textContent = '▾'; toggle.setAttribute('aria-expanded', 'true'); toggle.setAttribute('aria-label', 'Collapse machine');
    toggle.onclick = () => {
      body.hidden = !body.hidden;
      toggle.textContent = body.hidden ? '▸' : '▾';
      toggle.setAttribute('aria-expanded', String(!body.hidden));
      toggle.setAttribute('aria-label', body.hidden ? 'Expand machine' : 'Collapse machine');
    };
    title.className = 'machine-title';
    title.onclick = () => { if (body.hidden) toggle.click(); activate(id); };
    const approval = document.createElement('button');
    approval.className = 'shortcut-pending'; approval.hidden = true;
    approval.textContent = 'Review shortcut';
    approval.onclick = () => activate(id);
    header.append(toggle, dot, title, approval); group.append(header, body);
    for (const [key, node] of view.nodes) node.classList.add(key);
    group.addEventListener('click', event => {
      if (event.target.closest('.thread, .project-new')) activate(id, false, false);
      else if (event.target.closest('.project-menu-button, .project-more')) activate(id);
    }, true);
    group.addEventListener('contextmenu', () => activate(id), true);
    view.search.addEventListener('input', () => {
      query = view.search.value;
      for (const other of views.values()) {
        if (other !== view) { other.search.value = query; other.search.oninput(); }
        if (query && other.body.hidden) other.toggle.click();
      }
    });
    view.search.value = query;
    let observer;
    if (id !== 'primary') {
      const child = view.window.document;
      child.body.classList.add('machine-child');
      observer = new MutationObserver(updateLayer);
      for (const overlay of child.querySelectorAll('dialog, #thread-menu, #project-menu')) {
        observer.observe(overlay, { attributes: true, attributeFilter: ['open', 'hidden'] });
      }
    }
    const doc = view.window.document;
    const back = doc.getElementById('chat-back'), forward = doc.getElementById('chat-forward');
    back.hidden = forward.hidden = false;
    back.onclick = () => navigate(trail[backIndex()]);
    forward.onclick = () => navigate(trail[position + 1]);
    doc.addEventListener('keydown', navigationKey, true);
    doc.addEventListener('pointerdown', () => closeSwitcher(), true);
    doc.addEventListener('keyup', event => { if (event.key === 'Control') closeSwitcher(true); }, true);
    view.window.addEventListener('blur', () => closeSwitcher());
    views.set(id, { ...view, group, title, body, toggle, observer, approval, back, forward });
    const refresh = view.setup({ api: view.api, id, list, update, activate: key => activate(key, true) });
    if (id === 'primary') syncFrames();
    else showGroups();
    if (pendingSettings === id) { pendingSettings = null; activate(id, true); }
    return {
      refresh, soundClock, approval,
      visit: () => visit(id), forget: archived => updateVisits(id, archived),
      relink: parts => updateVisits(id, new Set(parts.map(part => part.id)), parts.at(-1).id),
      current: () => id === active,
      automatic: () => machines.find(machine => machine.id === id)?.autoConnect,
      status(connected, text, options) {
        dot.classList.toggle('online', connected);
        dot.title = text;
        const profile = machines.find(machine => machine.id === id);
        if (profile && options) {
          profile.label = options.mode === 'local' ? 'Local' : options.host + (Number(options.port) === 22 ? '' : ':' + options.port);
          title.textContent = profile.name || profile.label;
        }
      }
    };
  }
  return { register };
}
