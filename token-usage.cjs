const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function tokenTotals(input, output, cached, reportedTotal) {
  const inputTokens = count(input), outputTokens = count(output), cachedInputTokens = count(cached);
  const totalTokens = count(reportedTotal) ?? (inputTokens !== undefined && outputTokens !== undefined ? count(inputTokens + outputTokens) : undefined);
  if (totalTokens === undefined) return null;
  return { totalTokens, ...(inputTokens !== undefined && { inputTokens }), ...(outputTokens !== undefined && { outputTokens }), ...(cachedInputTokens !== undefined && { cachedInputTokens }) };
}

function sumTokenTotals(totals) {
  if (!totals.length || totals.some(total => !total)) return null;
  const sum = name => totals.every(total => count(total[name]) !== undefined) ? totals.reduce((result, total) => result + total[name], 0) : undefined;
  return tokenTotals(sum('inputTokens'), sum('outputTokens'), sum('cachedInputTokens'), sum('totalTokens'));
}

function codexTokenRecord(line) {
  if (!line.includes('"token_count"')) return null;
  try {
    const { type, payload } = JSON.parse(line);
    if (type !== 'event_msg' || payload?.type !== 'token_count') return null;
    const total = payload.info?.total_token_usage;
    return total ? tokenTotals(total.input_tokens, total.output_tokens, total.cached_input_tokens, total.total_tokens) : null;
  } catch { return null; }
}

// Usage snapshots are cumulative. Search backwards without reading a long rollout into memory.
async function readCodexTokenUsage(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !file.endsWith('.jsonl')) return null;
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const chunkSize = 64 * 1024, maxRecordSize = 256 * 1024;
    let offset = stat.size, suffix = Buffer.alloc(0), oversized = false;
    while (offset > 0) {
      const size = Math.min(offset, chunkSize);
      offset -= size;
      const chunk = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(chunk, 0, size, offset);
      if (bytesRead !== size) return null;
      let end = size;
      while (end > 0) {
        const newline = chunk.lastIndexOf(10, end - 1);
        const part = chunk.subarray(newline + 1, end);
        if (!oversized && part.length + suffix.length <= maxRecordSize) suffix = suffix.length ? Buffer.concat([part, suffix]) : part;
        else { oversized = true; suffix = Buffer.alloc(0); }
        if (newline < 0) break;
        if (!oversized) {
          const total = codexTokenRecord(suffix);
          if (total) return total;
        }
        suffix = Buffer.alloc(0); oversized = false; end = newline;
      }
    }
    return oversized ? null : codexTokenRecord(suffix);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally { await handle?.close(); }
}

async function claudeFileUsage(name, stat, prior) {
  const sameFile = prior && prior.stat.ino === stat.ino && prior.stat.dev === stat.dev;
  if (sameFile && prior.stat.size === stat.size && prior.stat.mtimeMs === stat.mtimeMs && prior.stat.ctimeMs === stat.ctimeMs) {
    return prior;
  }
  let start = 0;
  // Only reuse complete lines when the previous end still matches.
  if (sameFile && stat.size > prior.stat.size && prior.tail.at(-1) === 10) {
    const handle = await fs.promises.open(name, 'r');
    try {
      const sample = Buffer.alloc(prior.tail.length);
      const { bytesRead } = await handle.read(sample, 0, sample.length, prior.stat.size - sample.length);
      if (bytesRead === sample.length && sample.equals(prior.tail)) start = prior.stat.size;
    } finally { await handle.close(); }
  }
  const totals = start ? new Map(prior.totals) : new Map();
  const stream = fs.createReadStream(name, { start, end: stat.size - 1 });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const tailBytes = 4096;
  let tail = start ? prior.tail : Buffer.alloc(0);
  stream.on('data', chunk => { tail = (chunk.length >= tailBytes ? chunk : Buffer.concat([tail, chunk])).subarray(-tailBytes); });
  try {
    for await (const line of lines) {
      if (!line.includes('"usage"')) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type !== 'assistant' || !event.message?.usage) continue;
      const id = event.message.id || event.uuid;
      if (!id) continue;
      const usage = event.message.usage, input = count(usage.input_tokens), output = count(usage.output_tokens);
      const cached = count(usage.cache_read_input_tokens) ?? 0, created = count(usage.cache_creation_input_tokens) ?? 0;
      if (input === undefined || output === undefined) continue;
      const total = tokenTotals(input + cached + created, output, cached);
      if (total && (!totals.has(id) || totals.get(id).totalTokens <= total.totalTokens)) totals.set(id, total);
    }
  } finally { lines.close(); stream.destroy(); }
  return { stat, totals, tail: Buffer.from(tail) };
}

async function readClaudeTokenUsage(file, cache = new Map()) {
  if (!file) return null;
  const subagents = path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents');
  let children;
  try { children = await fs.promises.readdir(subagents, { withFileTypes: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; children = []; }
  const files = [file, ...children.filter(entry => entry.isFile() && entry.name.endsWith('.jsonl')).map(entry => path.join(subagents, entry.name)).sort()];
  const previous = cache.get(file), entries = new Map();
  const stats = await Promise.all(files.map(name => fs.promises.stat(name).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  })));
  for (const [index, name] of files.entries()) {
    const stat = stats[index];
    if (!stat?.isFile() || !stat.size) continue;
    try { entries.set(name, await claudeFileUsage(name, stat, previous?.entries.get(name))); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (previous?.entries.size === entries.size && files.every(name => entries.get(name) === previous.entries.get(name))) return previous.total;
  const totals = new Map();
  for (const entry of entries.values()) {
    for (const [id, total] of entry.totals) {
      if (!totals.has(id) || totals.get(id).totalTokens <= total.totalTokens) totals.set(id, total);
    }
  }
  const total = sumTokenTotals([...totals.values()]);
  cache.delete(file);
  cache.set(file, { entries, total });
  if (cache.size > 8) cache.delete(cache.keys().next().value);
  return total;
}

module.exports = { tokenTotals, sumTokenTotals, readCodexTokenUsage, readClaudeTokenUsage };
