// iPhone only. Tells the app which chats are being worked on, so it can keep listening and notify the person after they leave.
(() => {
  const tell = window.remoteCodexRunning;
  if (!tell) return;
  const longest = 10_000;
  let reported = '';

  // A notification that started the app says which chat to open. The page then starts with that one.
  const first = window.remoteCodexFirstChat;
  if (typeof first === 'string') {
    try {
      const { machine } = JSON.parse(localStorage.getItem('android-profile')) || {};
      if (machine) localStorage.setItem('android-last-draft:' + machine, JSON.stringify({ machine, kind: 'composer', threadId: first, cwd: null, projectId: null }));
    } catch {}
  }

  const known = id => state.thread?.id === id ? state.thread : state.pinnedThreads.get(id) ?? state.threads.find(thread => thread.id === id);
  const line = text => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  function running() {
    const chats = new Map(state.active);
    // A message that is on its way has no turn yet.
    const machine = accessKey() + ':';
    for (const [key, operation] of composerSends) {
      const id = key.startsWith(machine) && key.slice(machine.length);
      if (id && !operation.scheduling && !chats.has(id)) chats.set(id, null);
    }
    // The person has already seen a question that is on the page.
    return [...chats].filter(([id]) => !interactionStatus(id)).map(([id, turn]) => {
      const thread = known(id), provider = threadProvider(thread ?? { id });
      return { id, turn: typeof turn === 'string' ? turn : null, title: line(thread && titleOf(thread)) || 'Chat', provider, agent: agentName(provider) };
    }).concat(state.sendOperation ? [{ id: 'new', turn: null, title: 'New conversation', provider: '', agent: agentName() }] : []);
  }
  function report() {
    // While the page is disconnected it knows nothing new.
    if (typeof state === 'undefined' || !state.connected) return;
    const chats = running(), next = JSON.stringify(chats);
    if (next === reported) return;
    reported = next;
    tell(chats);
  }
  // Leaving the app right after sending must not lose the message. The app waits for this before the page sleeps.
  window.remoteCodexSettled = async () => {
    const end = Date.now() + longest;
    while (state.connected && (composerSends.size || state.sendOperation || state.dispatching.size) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 100));
    return state.connected ? running() : null;
  };
  window.remoteCodexOpen = async id => {
    const end = Date.now() + 30_000;
    while ((!state.connected || state.connecting || state.loading) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 100));
    if (state.thread?.id !== id) await openConversationLink(id).catch(showError);
  };
  // Whoever comes back wants to see what is new, also when they had scrolled up before. A touch ends this, so nobody is pulled away while reading.
  let returns = 0;
  window.remoteCodexReturned = async () => {
    const own = ++returns, end = Date.now() + 20_000, timeline = document.getElementById('timeline');
    let touched = false;
    const touch = () => { touched = true; };
    timeline.addEventListener('touchstart', touch, { once: true, passive: true });
    // The chat may still have to load, and long answers need a moment to be drawn.
    for (let calm = 0; calm < 10 && own === returns && !touched && !state.messageEdit && Date.now() < end; calm = state.connected && !state.connecting && !state.loading ? calm + 1 : 0) {
      scrollToBottom(true);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    timeline.removeEventListener('touchstart', touch);
    return own === returns ? { gap: Math.round(timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop), touched } : null;
  };
  addEventListener('DOMContentLoaded', () => {
    window.agent.onNotification(() => queueMicrotask(report));
    if (typeof first === 'string') void window.remoteCodexOpen(first);
    addEventListener('submit', () => queueMicrotask(report));
    setInterval(report, 500);
  });
})();
