const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { generateTitle, workflowVerdict } = require('./openrouter.js');

async function readThreadForTitle(connection, threadId, current, wait = delay) {
  for (const pause of [0, 100, 250, 500, 1000, 2000]) {
    if (!current()) return null;
    if (pause) await wait(pause);
    if (!current()) return null;
    try { return await connection.call('thread/read', { threadId, includeTurns: false }); }
    catch (error) { if (!/rollout at [^\r\n]+ is empty(?:\.|$)/i.test(error.message)) throw error; }
  }
  return null;
}

function titleKey(directory, safeStorage) {
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY;
  const file = path.join(directory, 'title-key.enc');
  if (!fs.existsSync(file)) throw new Error('OpenRouter key unavailable. Set OPENROUTER_API_KEY or configure the local title key.');
  if (!safeStorage.isEncryptionAvailable()) throw new Error('System encryption is unavailable for the OpenRouter key.');
  return safeStorage.decryptString(fs.readFileSync(file));
}

module.exports = { generateTitle, workflowVerdict, titleKey, readThreadForTitle };
