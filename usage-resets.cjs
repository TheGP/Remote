const { randomUUID } = require('node:crypto');

const checkIntervalMs = 60000;
const validFiveHourWindow = window => window?.windowDurationMins === 300 && Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100;
const fullWindowEnd = () => Date.now() / 1000 + 5 * 3600;
const locationName = machine => machine === 'access:local' ? 'this computer' : machine.slice('access:'.length);

function createUsageResets(connection, checkSender, confirm, preferences) {
  let pending = false, checking, nextCheck = 0, lastSession, lastModel;
  const emptyUntil = new Map();
  const setting = machine => preferences.readForList().zcodeAutoReset?.[machine];
  async function configure(event, machine, enabled) {
    checkSender(event);
    if (!machine || machine !== connection.machine || typeof enabled !== 'boolean') throw new Error('Check your connection and reopen Settings.');
    if (enabled) {
      const choice = await confirm({
        type: 'warning', title: 'ZCode automatic resets', message: 'Allow automatic 5-hour resets?',
        detail: `When 1% or less remains, ZCode on ${locationName(machine)} can spend one 5-hour card without asking again. This cannot be undone. Weekly cards are excluded.`,
        buttons: ['Cancel', 'Enable automatic resets'], defaultId: 0, cancelId: 0
      });
      checkSender(event);
      if (machine !== connection.machine) throw new Error('Connection changed. Reopen Settings.');
      if (choice.response !== 1) return setting(machine)?.enabled === true;
    }
    preferences.setZCodeAutoReset(machine, { ...setting(machine), enabled });
    checking = null;
    emptyUntil.clear();
    nextCheck = 0;
    return enabled;
  }
  async function use(event, { machine, provider, model, creditId }) {
    checkSender(event);
    if (pending) throw new Error('A reset is already in progress.');
    if (!['codex', 'zcode'].includes(provider) || typeof creditId !== 'string' || !creditId.trim()) throw new Error('Invalid reset selection.');
    const agent = connection.connectionFor(provider), session = agent.session;
    const current = () => {
      checkSender(event);
      if (machine !== connection.machine || agent !== connection.connectionFor(provider) || agent.session !== session) throw new Error('Connection changed. Reopen Usage.');
    };
    current();
    const params = provider === 'zcode' ? { model } : {};
    checking = null;
    pending = true;
    try {
      const { rateLimits, rateLimitResetCredits: summary } = await connection.call('account/rateLimits/read', { ...params, excludeResetCreditDetails: false }, undefined, { provider });
      current();
      const credit = summary?.credits?.find(item => item.id === creditId && item.status === 'available');
      const expired = () => credit.expiresAt != null && !(credit.expiresAt > Date.now() / 1000);
      if (!credit || !(summary.availableCount > 0) || expired()) return 'noCredit';
      const name = provider === 'codex' ? 'Codex' : 'ZCode';
      const scope = provider === 'codex' ? 'eligible usage limits' : credit.resetType === 'WEEK' ? 'weekly quota' : '5-hour quota';
      const host = locationName(machine);
      const expiry = credit.expiresAt ? ' Expires ' + new Date(credit.expiresAt * 1000).toLocaleString() + '.' : '';
      const choice = await confirm({
        type: 'warning', title: 'Confirm usage reset', message: `Reset ${name} ${scope}?`,
        detail: `This uses one reset for the ${name} account on ${host} and cannot be undone.${expiry}`,
        buttons: ['Cancel', 'Use reset'], defaultId: 0, cancelId: 0
      });
      if (choice.response !== 1) return 'cancelled';
      current();
      if (expired()) return 'noCredit';
      return await redeem(machine, provider, params, credit, rateLimits);
    } finally { pending = false; }
  }
  async function redeem(machine, provider, params, credit, limits) {
    // Record the attempt before sending. A lost response must not spend a second card.
    const previous = provider === 'zcode' && credit.resetType === 'FIVE_HOUR' && (setting(machine) ?? { enabled: false });
    if (previous) {
      const end = limits?.primary?.resetsAt;
      const attempts = limits?.resetScope
        ? { ...previous.attempts, [limits.resetScope]: end > Date.now() / 1000 ? end : fullWindowEnd() }
        : { '*': fullWindowEnd() };
      preferences.setZCodeAutoReset(machine, { ...previous, attempts });
    }
    const idempotencyKey = provider === 'zcode' ? credit.id : randomUUID();
    const result = await connection.call('account/rateLimitResetCredit/consume', { ...params, creditId: credit.id, idempotencyKey }, undefined, { provider });
    if (previous && ['notSubmitted', 'noCredit'].includes(result.outcome)) {
      preferences.setZCodeAutoReset(machine, { ...previous, enabled: setting(machine)?.enabled === true });
    }
    return result.outcome;
  }
  async function check(snapshot, model) {
    const machine = connection.machine, agent = connection.connections.get('zcode');
    if (!agent?.ready) return;
    const session = agent.session;
    if (lastSession !== session) { lastSession = session; checking = null; lastModel = undefined; nextCheck = 0; emptyUntil.clear(); }
    if (snapshot?.rateLimits?.primary) {
      lastModel = model;
      const { resetScope, primary } = snapshot.rateLimits;
      if (checking && resetScope && validFiveHourWindow(primary) && primary.usedPercent < 99) checking.recovered.add(resetScope);
    }
    if (checking || pending || (!snapshot && Date.now() < nextCheck)) return;
    let previous = setting(machine);
    if (previous?.enabled !== true || snapshot && !snapshot.rateLimits?.primary) return;
    // Older attempts have no account ID. Keep them until each account recovers or the window ends.
    if (previous.attempted) {
      previous = { enabled: true, attempts: { '*': previous.windowEnd || fullWindowEnd(), ...previous.attempts } };
      preferences.setZCodeAutoReset(machine, previous);
    }
    nextCheck = Date.now() + checkIntervalMs;
    const request = { recovered: new Set() };
    checking = request;
    const current = scope => checking === request && !request.recovered.has(scope) && connection.machine === machine && connection.connections.get('zcode') === agent && agent.session === session && agent.ready && setting(machine)?.enabled === true;
    const params = lastModel ? { model: lastModel } : {};
    const read = excludeResetCreditDetails => connection.call('account/rateLimits/read', { ...params, excludeResetCreditDetails }, undefined, { provider: 'zcode' });
    const availableCard = cards => cards?.availableCount > 0 && cards.credits?.filter(card => card.resetType === 'FIVE_HOUR' && card.status === 'available' && typeof card.id === 'string' && card.id && card.expiresAt > Date.now() / 1000)
      .sort((a, b) => a.expiresAt - b.expiresAt)[0];
    const attempts = previous.attempts || {};
    const fallback = attempts['*'] > Date.now() / 1000 ? attempts['*'] : null;
    const attemptEnd = scope => Object.hasOwn(attempts, scope) ? attempts[scope] : fallback;
    const eligible = account => {
      const window = account?.rateLimits?.primary;
      const scope = account?.rateLimits?.resetScope;
      if (!scope || !validFiveHourWindow(window)) return false;
      const now = Date.now() / 1000;
      if (window.resetsAt != null && (!Number.isFinite(window.resetsAt) || window.resetsAt <= now)) return false;
      const end = attemptEnd(scope);
      const recovered = window.usedPercent < 99;
      if (recovered) emptyUntil.delete(scope);
      if (recovered || end === 0) {
        // Older per-account records used zero for an unknown reset time.
        if (end != null) preferences.setZCodeAutoReset(machine, { ...previous, attempts: { ...attempts, [scope]: recovered ? null : fullWindowEnd() } });
        return false;
      }
      return end == null || end > 0 && end <= now;
    };
    try {
      // A UI refresh may have started before a reset. Only a fresh read can rearm it.
      const refresh = !snapshot || (attemptEnd(snapshot.rateLimits.resetScope) != null && snapshot.rateLimits.primary.usedPercent < 99);
      const account = refresh ? await read(true) : snapshot;
      const scope = account?.rateLimits?.resetScope;
      if (!current(scope) || (snapshot && scope !== snapshot.rateLimits.resetScope) || !eligible(account)) return;
      const cachedUntil = emptyUntil.get(scope);
      if (cachedUntil > Date.now() && !availableCard(snapshot?.rateLimitResetCredits)) {
        nextCheck = cachedUntil;
        return;
      }
      const deferInventory = () => {
        nextCheck = Date.now() + checkIntervalMs;
        emptyUntil.set(scope, nextCheck);
      };
      const inventoryFailed = error => {
        if (current(scope)) deferInventory();
        throw error;
      };
      const fresh = await read(false).catch(inventoryFailed);
      if (!current(scope) || fresh.rateLimits?.resetScope !== scope || !eligible(fresh)) return;
      const credit = availableCard(fresh.rateLimitResetCredits);
      if (!credit) return deferInventory();
      emptyUntil.delete(scope);
      const limits = fresh.rateLimits.primary.resetsAt == null ? account.rateLimits : fresh.rateLimits;
      const windowEnd = limits.primary.resetsAt;
      const prepared = await connection.call('account/rateLimitResetCredit/prepare', { ...params, creditId: credit.id, windowEnd }, undefined, { provider: 'zcode' }).catch(inventoryFailed);
      if (!current(scope) || (windowEnd != null && windowEnd <= Date.now() / 1000)) return 'notSubmitted';
      if (prepared.outcome !== 'prepared' || !prepared.ticket) {
        deferInventory();
        return prepared.outcome === 'noCredit' ? 'noCredit' : 'notSubmitted';
      }
      pending = true;
      try { return await redeem(machine, 'zcode', { ...params, windowEnd, ticket: prepared.ticket }, credit, limits); }
      finally { pending = false; }
    } finally { if (checking === request) checking = null; }
  }
  return { use, configure, check };
}

module.exports = { createUsageResets };
