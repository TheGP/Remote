const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../android/web/dictation.js'), 'utf8');

function page({ status, confirm = true }) {
  const actions = [], errors = [], timers = [];
  let changed, ready, submitted;
  const prompt = {
    value: '', selectionStart: 0, selectionEnd: 0, disabled: false, readOnly: false, inputs: 0,
    form: { sent: [], requestSubmit() { if (submit()) this.sent.push(prompt.value); } },
    setRangeText(text, start, end, mode) {
      const moved = this.selectionEnd > end ? this.selectionEnd + text.length - (end - start) : this.selectionEnd;
      this.value = this.value.slice(0, start) + text + this.value.slice(end);
      this.selectionStart = this.selectionEnd = mode === 'end' ? start + text.length : moved;
    },
    dispatchEvent(event) { if (event.type === 'input') this.inputs++; }
  };
  const submit = () => {
    let allowed = true;
    submitted({ target: prompt.form, preventDefault: () => { allowed = false; }, stopImmediatePropagation() {} });
    return allowed;
  };
  const button = { dataset: {}, setAttribute(name, value) { this[name] = value; } };
  const window = { agent: { dictation: {
    act: async action => { actions.push(action); return status; },
    onChange: callback => { changed = callback; }
  } } };
  vm.runInNewContext(source, {
    window, Date, Math, Error,
    Event: class { constructor(type) { this.type = type; } },
    showError: error => errors.push(error.message),
    confirm: () => confirm,
    setTimeout: callback => timers.push(callback),
    setInterval: () => 1, clearInterval: () => {},
    addEventListener: (type, callback) => { ready = callback; },
    document: {
      createElement: () => button,
      addEventListener: (type, callback) => { submitted = callback; },
      querySelector: selector => selector === '#prompt' ? prompt : { before: () => {} }
    }
  });
  ready();
  return { actions, errors, timers, prompt, button, submit, change: next => { status = next; changed(next); } };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('stays hidden where the phone cannot run the voice model', async () => {
  const { button } = page({ status: { phase: 'unsupported' } });
  await settle();
  assert.equal(button.hidden, true);
});

test('asks before downloading the voice model', async () => {
  for (const confirm of [false, true]) {
    const { actions, button } = page({ status: { phase: 'missing', bytes: 334728224 }, confirm });
    await settle();
    button.onclick();
    assert.deepEqual(actions, confirm ? ['status', 'download'] : ['status']);
  }
});

test('starts and stops with the same button', async () => {
  const { actions, button, change } = page({ status: { phase: 'ready' } });
  await settle();
  button.onclick();
  change({ phase: 'listening' });
  assert.equal(button['aria-label'], 'Stop dictating');
  button.onclick();
  change({ phase: 'working' });
  assert.equal(button.disabled, true);
  assert.deepEqual(actions, ['status', 'start', 'stop']);
});

test('places the text at the cursor once and tells the phone', async () => {
  const { actions, prompt, change } = page({ status: { phase: 'ready' } });
  await settle();
  prompt.value = 'Please the tests';
  prompt.selectionStart = prompt.selectionEnd = 6;
  const done = { phase: 'ready', result: { id: 1, text: 'run' } };
  change(done);
  change(done);
  assert.equal(prompt.value, 'Please run the tests');
  assert.equal(prompt.inputs, 1);
  assert.deepEqual(actions, ['status', 'placed']);
});

test('waits until a message being sent has left the box', async () => {
  const { timers, prompt, change } = page({ status: { phase: 'ready' } });
  await settle();
  prompt.value = 'First message';
  prompt.readOnly = true;
  change({ phase: 'ready', result: { id: 1, text: 'Second message' } });
  assert.equal(prompt.value, 'First message');
  Object.assign(prompt, { value: '', readOnly: false, selectionStart: 0, selectionEnd: 0 });
  timers.shift()();
  assert.equal(prompt.value, 'Second message');
});

test('shows why dictation failed', async () => {
  const { errors, change } = page({ status: { phase: 'ready' } });
  await settle();
  change({ phase: 'ready', error: 'No speech was heard.' });
  assert.deepEqual(errors, ['No speech was heard.']);
});

test('shows the words while the person talks and replaces them with the final text', async () => {
  const { actions, prompt, change } = page({ status: { phase: 'ready' } });
  await settle();
  prompt.value = 'Please thanks';
  prompt.selectionStart = prompt.selectionEnd = 6;
  change({ phase: 'listening' });
  change({ phase: 'listening', live: 'check the deep CK.' });
  assert.equal(prompt.value, 'Please check the deep CK thanks');
  change({ phase: 'listening', live: 'check the DeepSeek key' });
  assert.equal(prompt.value, 'Please check the DeepSeek key thanks');
  change({ phase: 'working', live: 'check the DeepSeek key' });
  change({ phase: 'ready', live: 'check the DeepSeek key', result: { id: 1, text: 'Check the DeepSeek API key.' } });
  assert.equal(prompt.value, 'Please Check the DeepSeek API key. thanks');
  assert.deepEqual(actions, ['status', 'placed']);
  change({ phase: 'listening' });
  change({ phase: 'listening', live: 'Again' });
  assert.equal(prompt.value, 'Please Check the DeepSeek API key. Again thanks');
});

test('follows the text when something is typed around it', async () => {
  const { prompt, change } = page({ status: { phase: 'ready' } });
  await settle();
  change({ phase: 'listening', live: 'run the' });
  prompt.value = 'First, run the now';
  prompt.selectionStart = prompt.selectionEnd = prompt.value.length;
  change({ phase: 'listening', live: 'run the tests' });
  assert.equal(prompt.value, 'First, run the tests now');
  assert.equal(prompt.selectionEnd, prompt.value.length);
});

test('ends when the words are corrected by hand or another chat is opened', async () => {
  for (const value of ['run a', 'Draft of another chat', '']) {
    const { actions, prompt, change } = page({ status: { phase: 'ready' } });
    await settle();
    change({ phase: 'listening', live: 'run the' });
    prompt.value = value;
    change({ phase: 'listening', live: 'run the tests' });
    assert.equal(prompt.value, value);
    assert.deepEqual(actions, ['status', 'discard']);
  }
});

test('keeps the shown words when the final text fails', async () => {
  const { errors, prompt, change } = page({ status: { phase: 'ready' } });
  await settle();
  change({ phase: 'listening', live: 'run the tests' });
  change({ phase: 'ready', live: 'run the tests', error: 'Out of memory' });
  assert.equal(prompt.value, 'run the tests');
  assert.deepEqual(errors, ['Out of memory']);
});

test('sending while talking finishes the text first', async () => {
  const { actions, prompt, submit, change } = page({ status: { phase: 'ready' } });
  await settle();
  change({ phase: 'listening', live: 'run the' });
  assert.equal(submit(), false);
  assert.deepEqual(actions, ['status', 'stop']);
  change({ phase: 'working', live: 'run the' });
  assert.equal(submit(), false);
  assert.deepEqual(prompt.form.sent, []);
  change({ phase: 'ready', live: 'run the', result: { id: 1, text: 'Run the tests.' } });
  assert.deepEqual(prompt.form.sent, ['Run the tests.']);
  assert.equal(submit(), true);
});

test('does not send when nothing was written', async () => {
  const { prompt, submit, change } = page({ status: { phase: 'ready' } });
  await settle();
  prompt.value = 'Typed';
  change({ phase: 'listening' });
  submit();
  change({ phase: 'ready', error: 'No speech was heard.' });
  change({ phase: 'listening' });
  change({ phase: 'ready', result: { id: 1, text: 'Later' } });
  assert.deepEqual(prompt.form.sent, []);
});

test('finds the words again after the page was reloaded', async () => {
  for (const [draft, expected] of [['Hi run the', 'Hi Run the tests.'], ['Hi run', 'Hi run Run the tests.']]) {
    const { prompt, change } = page({ status: { phase: 'working', live: 'run the' } });
    prompt.value = draft;
    prompt.selectionStart = prompt.selectionEnd = draft.length;
    await settle();
    change({ phase: 'ready', live: 'run the', result: { id: 3, text: 'Run the tests.' } });
    assert.equal(prompt.value, expected);
  }
});
