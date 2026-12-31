const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = css => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, selectors, body]) => selectors.split(',').map(selector => ({ selector: selector.trim(), body })));
const opacity = body => body.match(/(?:^|;)\s*opacity:\s*([\d.]+)/)?.[1];

// iOS spends the first tap on hover when hover reveals a button, so the tap itself does nothing.
test('no button on a phone appears only on hover', () => {
  const desktop = rules(read('style.css')), phone = rules(read('android/web/android.css'));
  const revealed = desktop.filter(rule => rule.selector.includes(':hover') && Number(opacity(rule.body)) > 0)
    .map(rule => rule.selector.match(/:hover\s+(\.[\w-]+)$/)?.[1]).filter(Boolean)
    .filter(name => desktop.some(rule => rule.selector === name && opacity(rule.body) === '0'));
  assert.ok(revealed.includes('.pin-thread') && revealed.includes('.project-menu-button'));
  for (const name of new Set(revealed)) {
    if (name === '.message-time') continue; // Plain text, so iOS does not wait for it.
    const visible = phone.some(({ selector, body }) => selector.startsWith('body[data-mobile]') && new RegExp(`\\${name}(?::not\\(\\.pinned\\))?$`).test(selector) &&
      (Number(opacity(body)) > 0 || /display:none/.test(body)));
    assert.ok(visible, `${name} stays hidden until hover on phones`);
  }
});

test('phones load the newest messages first', () => {
  const source = read('renderer.js');
  const lines = source.match(/^const (?:olderTurnLimit|initialTurnLimit|cachedTimelineLimit) = .*$/gm).join('\n');
  const limits = api => new Function('api', `${lines}\nreturn { initialTurnLimit, olderTurnStep, olderTurnLimit, savedTurnLimit, cachedTimelineLimit };`)(api);
  assert.deepEqual(limits({ mobile: true }), { initialTurnLimit: 2, olderTurnStep: 8, olderTurnLimit: 25, savedTurnLimit: 8, cachedTimelineLimit: 12 });
  assert.deepEqual(limits({}), { initialTurnLimit: 8, olderTurnStep: 25, olderTurnLimit: 25, savedTurnLimit: 8, cachedTimelineLimit: 4 });
});
