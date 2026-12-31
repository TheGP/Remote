// iPhone only. While the Mac's screen is open, the app shows what the AI does there and passes on what the person says.
(() => {
  const longestQuestion = 400, starting = 20_000;
  let timer = null, reported = '', problem = '';
  // The turn on show, whether it came from here, and an order that has not become a turn yet.
  let turn = null, isOurs = false, order = null, stopped = null, stopNext = false;

  const chat = () => state.thread?.id;
  const active = () => chat() && state.active.get(chat()) || null;
  const latest = () => [...state.items.values()].findLast(record => record.turnId)?.turnId ?? null;
  const notice = () => document.getElementById('error').hidden ? '' : document.getElementById('error-text').textContent.trim();
  const turnItems = id => id ? [...state.items.values()].filter(record => record.turnId === id).map(record => record.item) : [];
  const short = (text, length) => { const line = String(text ?? '').replace(/\s+/g, ' ').trim(); return line.length > length ? line.slice(0, length - 1) + '…' : line; };
  const words = item => (item.result?.content || []).map(part => part.text || '').join('\n');

  // The AI names a button by a reference such as @e12. The last look says what it is called.
  function called(reference, items) {
    const wanted = '@' + String(reference).replace(/^@/, '') + ' ';
    for (const item of [...items].reverse()) {
      if (item.server !== 'Mac') continue;
      const line = words(item).split('\n').find(line => line.startsWith(wanted));
      if (line) return line.match(/“([^”]*)”/)?.[1] || '';
    }
    return '';
  }
  function one(step, items) {
    const name = step.element ? called(step.element, items) : '';
    switch (step.action) {
      case 'open': return `Opening ${short(step.app || step.url || 'an app', 80)}`;
      case 'click': return name ? `Clicking “${name}”` : 'Clicking';
      case 'type': return `Typing “${short(step.text, 80)}”`;
      case 'select': return `Selecting “${short(step.text, 80)}”`;
      case 'keys': return `Pressing ${short(step.keys, 40)}`;
      case 'scroll': return `Scrolling ${step.direction || ''}`.trim();
      case 'wait': return 'Waiting';
      default: return '';
    }
  }
  function step(item, items) {
    const given = item.arguments || {};
    if (item.tool === 'look') return given.app ? `Looking at ${given.app}` : 'Looking at the screen';
    if (item.tool !== 'act') return short(item.tool, 40);
    return short((Array.isArray(given.steps) ? given.steps : []).map(step => one(step, items)).filter(Boolean).join(' · '), 280) || 'Working on the screen';
  }
  function doing(items) {
    const item = items.findLast(item => ['mcpToolCall', 'commandExecution', 'fileChange', 'agentMessage', 'webSearch'].includes(item.type));
    if (!item) return '';
    if (item.type === 'agentMessage') return short(item.text, 280);
    if (item.type === 'commandExecution') return `Running ${short(item.command, 80)}`;
    if (item.type === 'fileChange') return 'Changing files';
    if (item.type === 'webSearch') return 'Searching the web';
    return item.server === 'Mac' ? step(item, items) : `Using ${short(item.tool, 40)}`;
  }
  // Only the two buttons that the chat shows too. Everything else, and what is too long to read here, is answered there.
  function answers(id) {
    const buttons = [...(state.requestCards.get(id)?.querySelectorAll('.request-actions button') || [])];
    const allow = buttons.find(button => button.textContent === 'Allow once'), decline = buttons.find(button => button.textContent === 'Decline');
    return allow && decline ? { allow, decline } : null;
  }
  function question() {
    for (const [id, { params }] of state.requests) {
      if (params.threadId && params.threadId !== chat()) continue;
      const parts = [params.reason || params.message, params.command || params.grantRoot].filter(Boolean).map(String);
      const text = (parts.length > 1 && parts[0] === 'On the Mac’s screen' ? parts.slice(1) : parts).join('\n');
      const isShort = Boolean(text && text.length <= longestQuestion && params.command && answers(id));
      return { id: String(id), text: isShort ? text : short(text, longestQuestion) || 'The AI has a question.', short: isShort };
    }
    return null;
  }
  function report() {
    const running = active(), started = running || order && latest() !== order.before && latest();
    if (started && (order || started !== turn)) {
      isOurs = Boolean(order) || isOurs && started === turn;
      [turn, order] = [started, null];
      if (stopNext && running) stop();
    }
    if (order && Date.now() - order.at > starting) problem = 'The chat did not start on this. Look at it there.';
    if ((order || isOurs && !running) && notice()) problem = short(notice(), 300);
    if (problem) order = null;
    const items = turnItems(turn);
    const now = {
      name: agentName(), working: Boolean(running || order), question: question(), problem,
      onScreen: Boolean(order) || isOurs || items.some(item => item.server === 'Mac'),
      text: order ? '' : running ? doing(items) : short(items.findLast(item => item.type === 'agentMessage')?.text, 600)
    };
    const next = JSON.stringify(now);
    if (next === reported) return;
    reported = next;
    window.remoteCodexAssistant(now);
  }

  function stop() {
    const turnId = active();
    // An order that is still on its way stops as soon as it starts.
    stopNext = !turnId && Boolean(order);
    if (!turnId || turnId === stopped) return;
    stopped = turnId;
    rpc('turn/interrupt', { threadId: chat(), turnId }).catch(error => { stopped = null; problem = short(error.message, 300); report(); });
  }

  async function ask(text) {
    [problem, stopNext] = ['', false];
    try {
      if (!state.connected) throw new Error('The chat is not connected yet.');
      if (state.loading || openingConversation()) throw new Error('The chat is still loading. Say it again in a moment.');
      order = { before: latest(), at: Date.now() };
      // A turn that was just stopped takes a moment to end.
      for (let tries = 0; active() && active() === stopped && tries < 70; tries++) await new Promise(resolve => setTimeout(resolve, 100));
      // While it works, the AI hears a correction right away instead of after its last step.
      if (active() && supports('turn/steer') && state.owned.has(chat())) {
        await submitMessage({ text, images: [], input: messageInput(text, []), machine: accessKey(), thread: state.thread }, true);
      } else {
        const sent = await send(null, false, { shortcut: text, screen: true });
        if (!sent || sent.failed) throw new Error(notice() || 'The chat could not take this now. Look at it there.');
      }
    } catch (error) { problem = short(error.message || error, 300); }
    report();
  }

  window.remoteCodexOrder = message => {
    switch (message.type) {
      case 'watch':
        clearInterval(timer);
        [timer, reported, problem, order, isOurs, stopNext, turn] = [null, '', '', null, false, false, active()];
        if (message.on) { timer = setInterval(report, 250); report(); }
        break;
      case 'ask': ask(String(message.text)); report(); break;
      case 'stop': stop(); break;
      case 'answer': {
        const id = [...state.requests.keys()].find(id => String(id) === message.id), buttons = id !== undefined && answers(id);
        if (buttons) (message.allow ? buttons.allow : buttons.decline).click();
      }
    }
  };
})();
