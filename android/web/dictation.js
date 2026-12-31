// Dictation for the phone apps. The app records and writes the text on the phone; this adds the button and places the text.
(() => {
  const dictation = window.agent?.dictation;
  if (!dictation) return;
  const microphone = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
  let status = null, placed = 0, startedAt = 0, clock = null, sendWhenWritten = false, button, prompt;
  // What the box shows of the current dictation, and where. After a reload the box can hold an older version of it.
  let shown = null;

  const fail = error => showError(error instanceof Error ? error : new Error(error));
  const act = action => dictation.act(action).then(update, fail);

  /** Updates the dictated text in the box. Returns false if it is gone: edited, sent, or left behind in another chat. */
  function place(text) {
    const { value, selectionEnd } = prompt;
    shown ??= { at: selectionEnd, text: '' };
    let at = Math.min(shown.at, value.length);
    if (!value.startsWith(shown.text, at)) at = value.lastIndexOf(shown.text);
    if (at < 0) return false;
    const end = at + shown.text.length;
    const before = text && at && !/\s/.test(value[at - 1]) ? ' ' : '';
    const after = text && end < value.length && !/\s/.test(value[end]) ? ' ' : '';
    const next = before + text + after;
    if (next !== shown.text) {
      prompt.setRangeText(next, at, end, selectionEnd >= at && selectionEnd <= end ? 'end' : 'preserve');
      prompt.dispatchEvent(new Event('input', { bubbles: true }));
      if (prompt.selectionEnd === prompt.value.length) prompt.scrollTop = prompt.scrollHeight;
    }
    shown = { ...shown, at, text: next };
    return true;
  }

  function write() {
    const { phase, live, result } = status;
    // The box is locked while a message is being sent and emptied afterwards, so the text has to wait.
    const locked = prompt.disabled || prompt.readOnly;
    if (phase === 'listening') {
      // The newest words can still change, and a full stop after them comes and goes.
      if (!live || locked || shown?.lost || place(live.replace(/\.$/, ''))) return;
      shown.lost = true;
      if (!shown.reloaded) act('discard');
      return;
    }
    if (result && result.id !== placed) {
      if (locked) { setTimeout(write, 200); return; }
      placed = result.id;
      let written = place(result.text);
      if (!written && shown.reloaded) { shown = null; written = place(result.text); }
      const send = sendWhenWritten && written;
      act('placed');
      if (send) prompt.form.requestSubmit();
    }
    if (phase === 'ready') { shown = null; sendWhenWritten = false; }
  }

  function render() {
    const { phase, progress = 0 } = status;
    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    const [label, content] = {
      missing: ['Dictate', microphone],
      downloading: [`Downloading the voice model, ${Math.floor(progress * 100)}%`, `${Math.floor(progress * 100)}%`],
      ready: ['Dictate', microphone],
      listening: ['Stop dictating', `<i></i>${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`],
      working: ['Writing what you said', '<b></b>']
    }[phase];
    button.hidden = false;
    button.disabled = phase === 'working';
    button.dataset.phase = phase;
    if (button.title !== label) { button.title = label; button.setAttribute('aria-label', label); }
    if (button.dataset.content !== content) { button.dataset.content = content; button.innerHTML = content; }
  }

  function update(next) {
    if (next.phase === 'unsupported') return;
    if (next.phase === 'listening' && status?.phase !== 'listening') startedAt = Date.now();
    if (!status && next.live) shown = { at: 0, text: next.live.replace(/\.$/, ''), reloaded: true };
    status = next;
    clearInterval(clock);
    if (next.phase === 'listening') clock = setInterval(render, 250);
    render();
    if (next.error) fail(next.error);
    write();
  }

  function press() {
    if (status.phase === 'ready') act('start');
    else if (status.phase === 'listening') act('stop');
    else if (status.phase === 'missing') {
      const size = Math.round(status.bytes / 1e6);
      if (confirm(`Dictation needs a voice model on this phone. Download it once (${size} MB)? What you say never leaves the phone.`)) act('download');
    } else if (status.phase === 'downloading' && confirm('Stop downloading the voice model?')) act('cancel');
  }

  addEventListener('DOMContentLoaded', () => {
    prompt = document.querySelector('#prompt');
    button = document.createElement('button');
    button.id = 'dictate';
    button.type = 'button';
    button.hidden = true;
    button.onclick = press;
    // Keeps the keyboard open when it is already open.
    button.onmousedown = event => event.preventDefault();
    document.querySelector('#send').before(button);
    // Sending while still talking finishes the text first, so the last words are not missing.
    document.addEventListener('submit', event => {
      if (event.target !== prompt.form || !['listening', 'working'].includes(status?.phase)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      sendWhenWritten = true;
      if (status.phase === 'listening') act('stop');
    }, true);
    dictation.onChange(update);
    act('status');
  });
})();
