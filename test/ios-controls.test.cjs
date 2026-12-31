const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../ios/web/controls.js'), 'utf8');

function page({ wide = false, fold } = {}) {
  const sent = [], clicks = [], classes = new Set(), windowListeners = {};
  let ready, changed, wideChanged, openDialog = null;
  const element = (id, extra = {}) => ({
    id, hidden: false, disabled: false, listeners: {},
    addEventListener(type, callback) { this.listeners[type] = callback; },
    click() { clicks.push(id); },
    closest: selector => selector === '#' + id ? {} : null,
    ...extra
  });
  const elements = Object.fromEntries(['composer', 'new-chat', 'choose-project', 'conversation-info', 'open-settings', 'send', 'dictate'].map(id => [id, element(id)]));
  elements.timeline = element('timeline', { scrollHeight: 2000, clientHeight: 400, scrollTop: 100 });
  elements.prompt = element('prompt', { focus() { this.listeners.focus(); this.focused = true; }, blur() { this.focused = false; } });
  elements['conversation-usage-tooltip'] = element('conversation-usage-tooltip', { open: true, matches() { return this.open; }, hidePopover() { this.open = false; } });
  const toggle = element('conversations');
  elements['choose-project'].before = button => { elements[button.id] = button; };
  const window = {
    remoteCodexScreen: () => clicks.push('opened the Mac screen'),
    remoteCodexWide: { matches: wide, addEventListener: (type, callback) => { wideChanged = callback; } },
    remoteCodexControls: controls => sent.push(JSON.parse(JSON.stringify(controls)))
  };
  vm.runInNewContext(source, {
    window,
    addEventListener: (type, callback) => { if (type === 'DOMContentLoaded') ready = callback; else windowListeners[type] = callback; },
    MutationObserver: class { constructor(callback) { changed = callback; } observe() {} },
    document: {
      activeElement: elements.prompt,
      documentElement: { dataset: { fold } },
      body: { classList: { contains: name => classes.has(name), add: name => classes.add(name), remove: name => classes.delete(name) } },
      createElement: tag => element(undefined, { tag, setAttribute(name, value) { this[name] = value; } }),
      getElementById: id => elements[id],
      querySelector: selector => selector === 'dialog[open]' ? openDialog : toggle
    }
  });
  ready();
  const { timeline, composer } = elements;
  return {
    sent, clicks, elements, windowListeners, press: id => window.remoteCodexControl(id),
    changed: () => changed(), openDialog: () => { openDialog = {}; },
    setWide: matches => { window.remoteCodexWide.matches = matches; wideChanged(); },
    isCompact: () => classes.has('composer-compact'),
    scroll: distance => {
      timeline.listeners.touchstart({ touches: [{ clientY: 300 }] });
      timeline.listeners.touchmove({ touches: [{ clientY: 300 + distance }] });
    },
    tap: id => composer.listeners.click({ target: elements[id] })
  };
}

test('tells the app which buttons there are, once per change', () => {
  const { sent, elements, changed, setWide } = page();
  assert.deepEqual(sent, [{ conversations: true, start: true, menu: [
    { id: 'choose-project', title: 'Choose project', enabled: true },
    { id: 'conversation-info', title: 'Token usage', enabled: true },
    { id: 'open-settings', title: 'Macs and servers', enabled: true }
  ] }]);
  changed();
  assert.equal(sent.length, 1);
  elements['new-chat'].disabled = elements['choose-project'].disabled = elements['conversation-info'].hidden = true;
  changed();
  assert.equal(sent[1].start, false);
  assert.deepEqual(sent[1].menu.map(item => [item.id, item.enabled]), [['choose-project', false], ['open-settings', true]]);
  setWide(true);
  assert.equal(sent[2].conversations, false);
});

test('presses only the buttons it offered, and none behind an open window', () => {
  const { clicks, press, openDialog, elements, windowListeners } = page();
  for (const id of ['conversations', 'new-chat', 'choose-project', 'conversation-info', 'send', 'missing']) press(id);
  assert.deepEqual(clicks, ['conversations', 'new-chat', 'choose-project', 'conversation-info']);
  windowListeners.pointerdown();
  assert.equal(elements['conversation-usage-tooltip'].open, false);
  openDialog();
  press('new-chat');
  assert.equal(clicks.length, 4);
});

test('scrolling the chat makes the message box one line until it is touched', () => {
  const { elements, isCompact, scroll, tap } = page();
  scroll(5);
  assert.equal(isCompact(), false);
  elements.prompt.focused = true;
  scroll(-20);
  assert.equal(isCompact(), true);
  assert.equal(elements.prompt.focused, false);
  tap('send');
  assert.equal(isCompact(), true);
  tap('dictate');
  assert.equal(isCompact(), false);
  assert.equal(elements.prompt.focused, false);
  scroll(20);
  tap('composer');
  assert.equal(isCompact(), false);
  assert.equal(elements.prompt.focused, true);
});

test('keeps the newest message in view when the message box grows', () => {
  for (const [top, expected] of [[1600, 2000], [700, 700]]) {
    const { elements, scroll, tap } = page();
    scroll(20);
    elements.timeline.scrollTop = top;
    tap('prompt');
    assert.equal(elements.timeline.scrollTop, expected);
  }
});

test('keeps the full message box when nothing scrolls or it has its own half of the screen', () => {
  const short = page();
  short.elements.timeline.scrollHeight = 400;
  short.scroll(40);
  assert.equal(short.isCompact(), false);
  const laptop = page({ fold: 'horizontal' });
  laptop.scroll(40);
  assert.equal(laptop.isCompact(), false);
});

test('opens the Mac screen from the page and from the strip', () => {
  const { elements, clicks, press } = page();
  const button = elements['mac-screen'];
  assert.equal(button.tag, 'button');
  assert.equal(button.type, 'button');
  assert.equal(button['aria-label'], 'Mac screen');
  button.listeners.click();
  press('mac-screen');
  assert.deepEqual(clicks, ['opened the Mac screen', 'opened the Mac screen']);
});
