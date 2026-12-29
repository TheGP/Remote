const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { handoffIndex, handoffText, withHandoff, appendHandoff, cleanHandoffItem, handoffPage } = require('../handoff.js');

test('handoff sends bounded messages and changed paths, strips only a known context marker', () => {
  const input = [{ type: 'text', text: 'Continue' }, { type: 'image', url: 'attachment' }];
  const context = handoffText([{ items: [
    { type: 'userMessage', content: input }, { type: 'agentMessage', text: 'result'.repeat(2000) },
    { type: 'fileChange', changes: [{ path: 'file.txt', diff: 'secret' }] },
    { type: 'commandExecution', aggregatedOutput: 'secret' }, { type: 'reasoning', text: 'secret' }
  ] }], 'codex', 'Title');
  assert.equal(context.includes('secret'), false);
  assert.equal(context.includes('attachment'), false);
  assert.ok(context.includes('file.txt') && context.length < 4500);
  const token = randomUUID(), group = { parts: [{ token }] };
  const item = { type: 'userMessage', content: withHandoff(input, token, context) };
  const clean = cleanHandoffItem({ ...item, editText: item.content[0].text }, group);
  assert.deepEqual(clean.content, input);
  assert.equal(clean.editText, 'Continue');
  const edited = [{ type: 'text', text: 'New wording' }];
  assert.deepEqual(appendHandoff(edited, clean.handoffSuffix), withHandoff(edited, token, context));
  assert.deepEqual(cleanHandoffItem(item, { parts: [] }), item);
});

test('handoff pagination interleaves reused sessions once even across page boundaries', async () => {
  const group = { parts: [
    { id: 'a', provider: 'codex', through: 'a2' }, { id: 'b', provider: 'claude', through: 'b2' },
    { id: 'a', provider: 'codex', through: 'a4' }, { id: 'c', provider: 'zcode', through: 'c1' },
    { id: 'a', provider: 'codex' }
  ] };
  assert.equal(handoffIndex([group]).get('b'), group);
  const pages = { a: ['a6','a5','a4','a3','a2','a1'], b: ['b2','b1'], c: ['c1'] };
  for (const size of [1,2,3,8]) {
    const turns = [];
    let cursor;
    do {
      const page = await handoffPage(group, { limit: size, cursor }, async ({ threadId, cursor }) => {
        const offset = Number(cursor), ids = pages[threadId];
        const data = ids.slice(offset, offset + size).map(id => ({ id, items: [{ id }] }));
        return { data, nextCursor: offset + size < ids.length ? String(offset + size) : null };
      });
      turns.push(...page.data);
      cursor = page.nextCursor;
      assert.ok(turns.length <= 9);
    } while (cursor);
    assert.deepEqual(turns.map(t => t.id), ['a6','a5','c1','a4','a3','b2','b1','a2','a1']);
    assert.ok(turns.slice(2).every(t => t.items[0].historic));
  }
});

test('an unavailable older agent leaves the current page readable with a retry cursor', async () => {
  const group = { parts: [{ id: 'a', through: 'a1' }, { id: 'b' }] };
  const read = async ({ threadId }) => {
    if (threadId === 'a') throw Error('offline');
    return { data: [{ id: 'b1' }] };
  };
  const page = await handoffPage(group, { limit: 8 }, read);
  assert.equal(page.data[0].id, 'b1');
  await assert.rejects(handoffPage(group, { limit: 8, cursor: page.nextCursor }, read), /offline/);
});

test('history keeps live sequence and native recovery cursor separate from timeline pagination', async () => {
  const group = { parts: [{ id: 'a', through: 'a1' }, { id: 'b' }] };
  const native = { data: [{ id: 'b2' }], receivedSequence: 15, nextCursor: 'older-b' };
  const page = await handoffPage(group, { limit: 1 }, async () => native);
  assert.equal(page.receivedSequence, 15);
  assert.equal(page.nativePage.nextCursor, 'older-b');
  assert.notEqual(page.nextCursor, 'older-b');
});
