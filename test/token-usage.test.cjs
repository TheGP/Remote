const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readCodexTokenUsage, readClaudeTokenUsage, sumTokenTotals } = require('../token-usage.cjs');
const { CodexConnection } = require('../transport.cjs');

function workspace(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-codex-token-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
const line = value => JSON.stringify(value) + '\n';
const snapshot = (input, output, cached) => line({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: cached, total_tokens: input + output } } } });

test('Codex token usage reads the newest complete snapshot across large tool output and chunk boundaries', async t => {
  const directory = workspace(t), file = path.join(directory, 'conversation.jsonl');
  const expected = { inputTokens: 3000000000, outputTokens: 100000, cachedInputTokens: 2900000000, totalTokens: 3000100000 };
  fs.writeFileSync(file, snapshot(100, 20, 10) + snapshot(expected.inputTokens, expected.outputTokens, expected.cachedInputTokens) + line({ type: 'tool_output', output: 'x'.repeat(700000) }) + ' '.repeat(200000) + '\n{"type":"event_msg","payload":{"type":"token_count"');
  assert.deepEqual(await readCodexTokenUsage(file), expected);
  fs.writeFileSync(file, line({ type: 'event_msg', payload: { type: 'token_count', info: null } }));
  assert.equal(await readCodexTokenUsage(file), null);
});

test('Codex usage RPC resolves the native conversation and preserves remote billing summaries', async t => {
  const directory = workspace(t), file = path.join(directory, 'conversation.jsonl');
  fs.writeFileSync(file, snapshot(150, 25, 100));
  const connection = new CodexConnection();
  const native = connection.call.bind(connection);
  connection.options = { mode: 'local' };
  connection.call = async (method, params, timeout) => {
    if (method === 'thread/read') { assert.deepEqual(params, { threadId: 'chat', includeTurns: false }); return { thread: { id: 'chat', path: file } }; }
    if (method === 'account/usage/read') { assert.deepEqual(params, { threadId: 'chat' }); return { threadUsage: { threadId: 'chat', groups: [{ inputTokens: 100, outputTokens: 10, cachedInputTokens: 80, totalTokens: 110 }, { inputTokens: 50, outputTokens: 15, cachedInputTokens: 20, totalTokens: 65 }] } }; }
    return native(method, params, timeout);
  };
  const total = { totalTokens: 175, inputTokens: 150, outputTokens: 25, cachedInputTokens: 100 };
  assert.deepEqual(await connection.call('thread/tokenUsage/read', { threadId: 'chat', path: '/ignored' }), { total });
  connection.options.mode = 'ssh';
  assert.deepEqual(await connection.call('thread/tokenUsage/read', { threadId: 'chat' }), { total, estimated: true });
  assert.equal(sumTokenTotals([{ totalTokens: 40 }, null]), null);
});

test('Claude token totals include caching and subagents and deduplicate repeated message records', async t => {
  const directory = workspace(t), file = path.join(directory, 'conversation.jsonl');
  const agentFolder = path.join(directory, 'conversation', 'subagents'); fs.mkdirSync(agentFolder, { recursive: true });
  const assistant = (id, input, output, read = 0, written = 0) => line({ type: 'assistant', message: { id, usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: written } } });
  fs.writeFileSync(file, assistant('original', 10, 4, 100, 20) + assistant('original', 10, 8, 100, 20) + assistant('second', 50, 10));
  fs.writeFileSync(path.join(agentFolder, 'agent-one.jsonl'), assistant('original', 10, 8, 100, 20) + assistant('delegated', 5, 7, 20, 3));
  const cache = new Map(), streams = t.mock.method(fs, 'createReadStream');
  const expected = { totalTokens: 233, inputTokens: 208, outputTokens: 25, cachedInputTokens: 120 };
  assert.deepEqual(await readClaudeTokenUsage(file, cache), expected);
  assert.equal(streams.mock.callCount(), 2);
  assert.deepEqual(await readClaudeTokenUsage(file, cache), expected);
  assert.equal(streams.mock.callCount(), 2);
  const size = fs.statSync(file).size;
  fs.appendFileSync(file, assistant('third', 10, 5));
  assert.equal((await readClaudeTokenUsage(file, cache)).totalTokens, 248);
  assert.equal(streams.mock.callCount(), 3);
  assert.equal(streams.mock.calls[2].arguments[1].start, size);
  const secondAgent = path.join(agentFolder, 'agent-two.jsonl');
  fs.writeFileSync(secondAgent, assistant('another-agent', 10, 10));
  assert.equal((await readClaudeTokenUsage(file, cache)).totalTokens, 268);
  fs.appendFileSync(secondAgent, assistant('another-message', 5, 10));
  assert.equal((await readClaudeTokenUsage(file, cache)).totalTokens, 283);
  fs.unlinkSync(secondAgent);
  assert.equal((await readClaudeTokenUsage(file, cache)).totalTokens, 248);
  const partial = assistant('partial', 20, 5);
  fs.appendFileSync(file, partial.slice(0, -8));
  assert.equal((await readClaudeTokenUsage(file, cache)).totalTokens, 248);
  fs.appendFileSync(file, partial.slice(-8));
  assert.equal((await readClaudeTokenUsage(file, cache)).totalTokens, 273);
  fs.writeFileSync(file, assistant('replacement', 1, 2) + ' '.repeat(1000) + '\n');
  assert.equal((await readClaudeTokenUsage(file, cache)).totalTokens, 3 + 138 + 35);
});
