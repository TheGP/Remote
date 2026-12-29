const test = require('node:test');
const assert = require('node:assert/strict');
const { createUsageResets } = require('../usage-resets.cjs');
const { rendererMethods } = require('../providers.cjs');

const prepare = 'account/rateLimitResetCredit/prepare';
const consume = 'account/rateLimitResetCredit/consume';

test('only explicit confirmation can spend a selected reset on the original connection', async () => {
  assert.ok(!rendererMethods.includes(consume));
  assert.ok(!rendererMethods.includes(prepare));
  const credit = { id: 'chosen', status: 'available', expiresAt: Date.now() / 1000 + 60 };
  const selection = { provider: 'codex', machine: 'access:local', creditId: credit.id };
  const writes = [];
  let agent = {}, choice;
  const connection = {
    machine: selection.machine, connectionFor: () => agent,
    async call(method, params, timeout, context) {
      assert.equal(context.provider, selection.provider);
      if (method === 'account/rateLimits/read') return { rateLimitResetCredits: { availableCount: 1, credits: [credit] } };
      assert.equal(method, consume); writes.push(params);
      return { outcome: 'reset' };
    }
  };
  const { use: reset } = createUsageResets(connection, event => assert.equal(event, 'trusted'), options => {
    assert.equal(options.defaultId, 0);
    assert.equal(options.cancelId, 0);
    assert.deepEqual(options.buttons, ['Cancel', 'Use reset']);
    assert.match(options.message, /Codex/);
    return choice.promise;
  });
  const run = () => reset('trusted', selection);
  await assert.rejects(reset('other', selection));
  await assert.rejects(reset('trusted', { ...selection, machine: 'access:other' }), /changed/);
  assert.equal(await reset('trusted', { ...selection, creditId: 'missing' }), 'noCredit');
  choice = Promise.withResolvers();
  const cancelled = run();
  await assert.rejects(run(), /already in progress/);
  choice.resolve({ response: 0 });
  assert.equal(await cancelled, 'cancelled');
  choice = Promise.withResolvers();
  const changed = run();
  await Promise.resolve();
  agent = {}; choice.resolve({ response: 1 });
  await assert.rejects(changed, /changed/);
  choice = Promise.withResolvers();
  const reconnected = run();
  await Promise.resolve();
  agent.session = {}; choice.resolve({ response: 1 });
  await assert.rejects(reconnected, /changed/);
  assert.equal(writes.length, 0);
  assert.equal(await run(), 'reset');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].creditId, credit.id);
  assert.match(writes[0].idempotencyKey, /^[0-9a-f-]{36}$/);
  credit.expiresAt = 1;
  assert.equal(await run(), 'noCredit');
  assert.equal(writes.length, 1);
});

test('ZCode shows separate windows and rechecks the account and inventory before using a card', async () => {
  const { zcodeResets } = await import('../zcode-usage.mjs');
  const expires = Math.floor(Date.now() / 1000) + 600;
  const status = {
    available_five_hour_resets: [{ expire_at: 1 }, { expire_at: expires + 5 }, { expire_at: expires }],
    available_week_resets: [{ expire_at: expires * 1000 }]
  };
  const tokens = { jwt: 'fixture', plan: 'plan' };
  const account = { family: 'zai', loadTokens: async () => tokens };
  const posts = [];
  const fetcher = async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer fixture');
    assert.equal(options.headers['X-Bigmodel-Authorization'], tokens.plan);
    assert.equal(options.headers['Bigmodel-Target-Type'], 'PERSONAL');
    if (options.method === 'POST') {
      assert.equal(url, 'https://zcode.z.ai/api/v1/coding-plan/reset/use');
      posts.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ code: 0, data: { used: true } }) };
    }
    assert.equal(url, 'https://zcode.z.ai/api/v1/coding-plan/reset/status');
    return { ok: true, json: async () => ({ code: 0, data: status }) };
  };
  const { availableCount, credits } = await zcodeResets(account, null, fetcher);
  assert.equal(availableCount, 3);
  assert.deepEqual(credits.map(c => [c.resetType, c.count, c.expiresAt]), [['FIVE_HOUR', 2, expires], ['WEEK', 1, expires]]);
  assert.equal(posts.length, 0);
  const redeem = { creditId: credits[1].id, idempotencyKey: 'one-attempt' };
  assert.deepEqual(await zcodeResets(account, redeem, fetcher), { outcome: 'reset' });
  assert.deepEqual(posts, [{ reset_type: 'WEEK', idempotency_key: 'one-attempt' }]);
  tokens.plan = 'changed';
  assert.deepEqual(await zcodeResets(account, redeem, fetcher), { outcome: 'noCredit' });
  tokens.plan = 'plan'; status.available_week_resets = [];
  assert.deepEqual(await zcodeResets(account, redeem, fetcher), { outcome: 'noCredit' });
  tokens.jwt = '';
  assert.deepEqual(await zcodeResets(account, redeem, fetcher), { outcome: 'notSubmitted' });
  await assert.rejects(zcodeResets(account, null, fetcher), /Sign in/);
  assert.equal(posts.length, 1);
});

test('automatic ZCode inventory checks are single-use, time-limited and tied to the login', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { zcodeResets } = await import('../zcode-usage.mjs');
  const tokens = { jwt: 'fixture', plan: 'plan' };
  const plan = { family: 'zai', loadTokens: async () => tokens };
  const card = { expire_at: Date.now() / 1000 + 600 };
  const status = { available_five_hour_resets: [card], available_week_resets: [card] };
  let posts = 0, reads = 0;
  const fetcher = async (url, options) => {
    if (options.method === 'POST') posts++;
    else reads++;
    return { ok: true, json: async () => ({ code: 0, data: options.method ? { used: true } : status }) };
  };
  const reset = params => zcodeResets(plan, params, fetcher);
  const { credits: [short, week] } = await reset(null);
  assert.equal((await reset({ prepareOnly: true, creditId: week.id })).outcome, 'notSubmitted');
  const prepare = async () => ({ creditId: short.id, idempotencyKey: short.id, ticket: (await reset({ prepareOnly: true, creditId: short.id })).ticket });
  const expired = await prepare();
  t.mock.timers.tick(15000);
  assert.equal((await reset(expired)).outcome, 'notSubmitted');
  const changed = await prepare();
  tokens.plan = 'other';
  assert.equal((await reset(changed)).outcome, 'noCredit');
  tokens.plan = 'plan';
  const delayed = Promise.withResolvers();
  const obsolete = zcodeResets(plan, { prepareOnly: true, creditId: short.id }, () => delayed.promise);
  const ready = await prepare();
  delayed.resolve({ ok: true, json: async () => ({ code: 0, data: status }) });
  assert.equal((await obsolete).outcome, 'notSubmitted');
  assert.equal(posts, 0);
  const before = reads;
  assert.equal((await reset(ready)).outcome, 'reset');
  assert.equal((await reset(ready)).outcome, 'notSubmitted');
  assert.equal(reads, before);
  assert.equal(posts, 1);
});

function autoFixture(t) {
  const fs = require('node:fs'), path = require('node:path');
  const { PreferencesStore } = require('../preferences.cjs');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'zcode-resets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'prefs.json'), machine = 'access:local';
  const now = Math.floor(Date.now() / 1000);
  const card = { id: 'short', resetType: 'FIVE_HOUR', status: 'available', expiresAt: now + 300 };
  const account = {
    rateLimits: { resetScope: 'account-a', primary: { windowDurationMins: 300, usedPercent: 99, resetsAt: now + 5000 } },
    rateLimitResetCredits: { availableCount: 1, credits: [card] }
  };
  const writes = [], reads = [];
  const connection = {
    machine, connections: new Map([['zcode', { ready: true, session: {} }]]),
    connectionFor(provider) { return this.connections.get(provider); },
    async call(method, params, timeout, context) {
      assert.equal(context.provider, 'zcode');
      if (method === 'account/rateLimits/read') { reads.push(params); return connection.read(); }
      if (method === prepare) return { outcome: 'prepared', ticket: 'ticket' };
      assert.equal(method, consume);
      writes.push(params);
      return { outcome: 'reset' };
    },
    read: () => account
  };
  const manager = (response = 1) => createUsageResets(connection, () => {}, async options => {
    assert.equal(options.defaultId, 0);
    assert.equal(options.cancelId, 0);
    assert.match(options.message, /automatic 5-hour|Reset ZCode 5-hour quota/);
    return { response };
  }, new PreferencesStore(file));
  return { manager, account, card, machine, reads, writes, connection, preferences: new PreferencesStore(file) };
}

test('ZCode auto reset requires opt-in and checks the 5-hour boundary and unexpired inventory', async t => {
  const { manager, account, card, machine, reads, writes, connection } = autoFixture(t);
  const { check, configure } = manager();
  const model = 'agent:zcode:model:glm';
  await check(account, model);
  assert.equal(await manager(0).configure(null, machine, true), false);
  await check();
  assert.equal(reads.length, 0);
  await assert.rejects(configure(null, 'access:other', true), /connection/);
  assert.equal(await configure(null, machine, true), true);
  const window = account.rateLimits.primary;
  for (window.usedPercent of [98.99, -1, 101, NaN, null, '99']) await check(account, model);
  window.usedPercent = 99; window.windowDurationMins = 10080;
  await check(account, model);
  window.windowDurationMins = 300;
  const cards = account.rateLimitResetCredits.credits = [
    { ...card, id: 'weekly', resetType: 'WEEK', expiresAt: card.expiresAt - 60 },
    { ...card, id: 'expired', expiresAt: 1 }, { ...card, status: 'used' }
  ];
  await check(account, model);
  assert.equal(writes.length, 0);
  cards.push({ ...card, id: 'later', expiresAt: card.expiresAt + 500 }, card);
  assert.equal(await check(account, model), 'reset');
  assert.deepEqual(writes, [{ creditId: card.id, idempotencyKey: card.id, model, ticket: 'ticket', windowEnd: window.resetsAt }]);
  await check(account, model);
  const restarted = manager();
  await restarted.check();
  await restarted.check({ rateLimits: { ...account.rateLimits, primary: { ...window, usedPercent: 10 } } }, model);
  await restarted.check(account, model);
  assert.equal(writes.length, 1);
  window.usedPercent = 10; await restarted.check(account, model);
  window.usedPercent = 100; await restarted.check(account, model);
  assert.equal(writes.length, 2);
  connection.machine = 'access:other';
  const before = reads.length;
  await restarted.check(account, model);
  assert.equal(reads.length, before);
});

test('automatic reset checks cannot spend after disabling, changing connections or recovering quota', async t => {
  const { manager, account, machine, writes, connection } = autoFixture(t);
  const { check, configure } = manager();
  for (const change of ['disable', 'switch', 'reconnect', 'refill']) {
    await configure(null, machine, true);
    const read = Promise.withResolvers();
    connection.read = () => read.promise;
    const first = check(account);
    if (change === 'disable') await configure(null, machine, false);
    if (change === 'switch') connection.connections.set('zcode', { ready: true, session: {} });
    if (change === 'reconnect') connection.connectionFor('zcode').session = {};
    if (change === 'refill') account.rateLimits.primary.usedPercent = 5;
    read.resolve(account);
    await first;
  }
  assert.equal(writes.length, 0);
});

test('reconnecting a ZCode adapter clears the previous model and polling delay', async t => {
  const { manager, account, machine, connection, reads } = autoFixture(t);
  const { check, configure } = manager();
  await configure(null, machine, true);
  account.rateLimits.primary.usedPercent = 10;
  await check(account, 'previous-model');
  connection.connectionFor('zcode').session = {};
  await check();
  assert.deepEqual(reads, [{ excludeResetCreditDetails: true }]);
});

test('automatic ZCode redemption stops if the window refills during the final inventory request', async t => {
  const { zcodeResets } = await import('../zcode-usage.mjs');
  const { manager, account, machine, connection, card } = autoFixture(t);
  const plan = { family: 'zai', loadTokens: async () => ({ jwt: 'fixture', plan: 'plan' }) };
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  account.rateLimits.primary.resetsAt = now / 1000 + 1;
  const fresh = structuredClone(account);
  const fetcher = async (url, options) => {
    assert.equal(options.method, undefined);
    const data = { available_five_hour_resets: [{ expire_at: card.expiresAt }], available_week_resets: [] };
    return { ok: true, json: async () => ({ code: 0, data }) };
  };
  connection.call = async (method, params) => method === prepare || method === consume
    ? zcodeResets(plan, { ...params, prepareOnly: method === prepare }, (...args) => { t.mock.timers.tick(2000); return fetcher(...args); })
    : { ...fresh, rateLimitResetCredits: await zcodeResets(plan, null, fetcher) };
  const { check, configure } = manager();
  await configure(null, machine, true);
  assert.equal(await check(account), 'notSubmitted');
  account.rateLimits.primary.resetsAt = Date.now() / 1000 + 1;
  fresh.rateLimits.primary.resetsAt = null;
  assert.equal(await check(account), 'notSubmitted');
});

test('a failed ZCode status check retries safely, but a lost POST response stays guarded', async t => {
  const { zcodeResets } = await import('../zcode-usage.mjs');
  const { manager, account, machine, connection, card } = autoFixture(t);
  const plan = { family: 'zai', loadTokens: async () => ({ jwt: 'fixture', plan: 'plan' }) };
  let checks = 0, posts = 0;
  const fetcher = async (url, options) => {
    if (options.method === 'POST') { posts++; throw new Error('Lost POST response'); }
    if (++checks === 2) throw new Error('Status unavailable');
    const data = { available_five_hour_resets: [{ expire_at: card.expiresAt }], available_week_resets: [] };
    return { ok: true, json: async () => ({ code: 0, data }) };
  };
  connection.call = async (method, params) => method === prepare || method === consume
    ? zcodeResets(plan, { ...params, prepareOnly: method === prepare }, fetcher)
    : { ...account, rateLimitResetCredits: await zcodeResets(plan, null, fetcher) };
  const { check, configure } = manager();
  await configure(null, machine, true);
  assert.equal(await check(account), 'notSubmitted');
  await check({ rateLimits: account.rateLimits });
  assert.equal(checks, 2);
  assert.equal(posts, 0);
  await assert.rejects(manager().check(account), /Lost POST response/);
  await manager().check(account);
  assert.equal(posts, 1);
});

test('overlapping ZCode checks and a restart after a lost response spend at most once', async t => {
  const { manager, account, machine, writes, connection, reads } = autoFixture(t);
  const { check, configure } = manager();
  await check(account, 'agent:zcode:model:glm');
  await configure(null, machine, true);
  const call = connection.call;
  connection.call = async (...args) => {
    const result = await call(...args);
    if (args[0] === consume) throw new Error('Lost response');
    return result;
  };
  await assert.rejects(Promise.all([check(), check(account)]), /Lost response/);
  assert.equal(reads[0].model, 'agent:zcode:model:glm');
  assert.equal(reads[0].excludeResetCreditDetails, true);
  assert.equal(reads[1].excludeResetCreditDetails, false);
  await manager().check();
  assert.equal(writes.length, 1);
});

test('background checks wait a minute and only rearm after a verified new window', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { manager, account, machine, reads, writes, card } = autoFixture(t);
  const { check, configure } = manager();
  await configure(null, machine, true);
  account.rateLimits.primary.resetsAt = Math.floor(Date.now() / 1000) + 90;
  await check();
  assert.equal(writes.length, 1);
  t.mock.timers.tick(59000);
  await check();
  assert.equal(reads.length, 2);
  t.mock.timers.tick(1000);
  await check();
  assert.equal(reads.length, 3);
  t.mock.timers.tick(31000);
  const restarted = manager();
  await restarted.check();
  assert.equal(writes.length, 1);
  account.rateLimits.primary.resetsAt += 18000;
  card.id = 'next';
  t.mock.timers.tick(60000);
  await restarted.check();
  assert.deepEqual(writes.map(item => item.creditId), ['short', 'next']);
});

test('automatic resets stay guarded per account across model switches and restarts', async t => {
  const { manager, machine, account, connection, writes, card } = autoFixture(t);
  const { check, configure } = manager();
  await configure(null, machine, true);
  assert.equal(await check(account, 'first'), 'reset');
  card.id = 'next';
  const other = structuredClone(account);
  other.rateLimits.resetScope = 'account-b';
  other.rateLimits.primary.usedPercent = 10;
  connection.read = () => other;
  await check(other, 'other');
  other.rateLimits.primary.usedPercent = 99;
  assert.equal(await check(other, 'other'), 'reset');
  connection.read = () => account;
  const restarted = manager();
  await restarted.check(account, 'another-model');
  assert.deepEqual(writes.map(item => item.model), ['first', 'other']);
});

test('empty reset inventory skips duplicate reads and an account switch cancels redemption', async t => {
  const { manager, machine, account, connection, reads, writes } = autoFixture(t);
  const { check, configure } = manager();
  await configure(null, machine, true);
  connection.read = () => ({ ...account, rateLimitResetCredits: { availableCount: 0, credits: [] } });
  await check(connection.read());
  await check({ ...account, rateLimitResetCredits: { availableCount: 1, credits: [{ ...account.rateLimitResetCredits.credits[0], resetType: 'WEEK' }] } });
  await check({ ...account, rateLimits: { primary: account.rateLimits.primary } });
  assert.equal(reads.length, 1);
  connection.read = () => ({ ...account, rateLimits: { ...account.rateLimits, resetScope: 'account-b' } });
  await check(account);
  assert.equal(reads.length, 2);
  assert.equal(writes.length, 0);
});

test('a manual 5-hour reset protects the next card when automation is enabled later', async t => {
  const { manager, account, card, machine, writes, preferences } = autoFixture(t);
  assert.equal(await manager().use(null, { machine, provider: 'zcode', creditId: card.id }), 'reset');
  assert.equal(preferences.read().zcodeAutoReset[machine].enabled, false);
  card.id = 'next';
  const restarted = manager();
  await restarted.configure(null, machine, true);
  await restarted.check();
  assert.equal(writes.length, 1);
  account.rateLimits.primary.usedPercent = 5;
  await restarted.check(account);
  account.rateLimits.primary.usedPercent = 99;
  assert.equal(await restarted.check(account), 'reset');
});

test('a legacy attempt without an end time waits for verified recovery or one full window', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { manager, account, card, machine, preferences, writes } = autoFixture(t);
  preferences.setZCodeAutoReset(machine, { enabled: true, attempted: true, windowEnd: null });
  const healthy = { rateLimits: { ...account.rateLimits, primary: { ...account.rateLimits.primary, usedPercent: 5 } } };
  await manager().check(healthy);
  await manager().check(account);
  assert.equal(writes.length, 0);
  account.rateLimits.primary.usedPercent = 5;
  await manager().check(account);
  account.rateLimits.primary.usedPercent = 99;
  assert.equal(await manager().check(account), 'reset');
  account.rateLimits.resetScope = 'unverified';
  card.id = 'other';
  await manager().check(account);
  assert.equal(writes.length, 1);
  t.mock.timers.tick(5 * 3600000);
  account.rateLimits.primary.resetsAt += 18000;
  card.expiresAt += 18000;
  assert.equal(await manager().check(account), 'reset');
});

test('missing reset timestamps and older account records expire after five hours across restarts', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { manager, account, machine, card, preferences, writes } = autoFixture(t);
  preferences.setZCodeAutoReset(machine, { enabled: true, attempts: { legacy: 0 } });
  account.rateLimits.primary.resetsAt = null;
  card.expiresAt += 18000;
  assert.equal(await manager().check(account), 'reset');
  card.id = 'next';
  account.rateLimits.resetScope = 'legacy';
  await manager().check(account);
  t.mock.timers.tick(5 * 3600000 - 1);
  await manager().check(account);
  account.rateLimits.resetScope = 'account-a';
  await manager().check(account);
  assert.equal(writes.length, 1);
  t.mock.timers.tick(1);
  assert.equal(await manager().check(account), 'reset');
  account.rateLimits.resetScope = 'legacy';
  card.id = 'legacy-next';
  assert.equal(await manager().check(account), 'reset');
});

test('background polling waits a full minute after a delayed empty inventory response', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { manager, account, machine, reads, connection } = autoFixture(t);
  const { check, configure } = manager();
  await configure(null, machine, true);
  account.rateLimitResetCredits = { availableCount: 0, credits: [] };
  connection.read = () => { t.mock.timers.tick(300); return account; };
  await check();
  assert.equal(reads.length, 2);
  t.mock.timers.tick(59999);
  await check();
  assert.equal(reads.length, 2);
  t.mock.timers.tick(1);
  await check();
  assert.equal(reads.length, 4);
});

test('a cached model switch keeps the original background inventory deadline', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { manager, account, machine, reads, writes, connection } = autoFixture(t);
  const { check, configure } = manager();
  await configure(null, machine, true);
  const empty = { ...account, rateLimitResetCredits: { availableCount: 0, credits: [] } };
  connection.read = () => empty;
  await check(empty, 'first');
  connection.read = () => account;
  t.mock.timers.tick(59000);
  await check({ rateLimits: account.rateLimits }, 'second');
  await check();
  assert.equal(reads.length, 1);
  t.mock.timers.tick(1000);
  assert.equal(await check(), 'reset');
  assert.deepEqual(writes.map(item => item.model), ['second']);
});

test('empty 5-hour inventory is cached across models for one minute per account', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { manager, account, machine, reads, card } = autoFixture(t);
  const { check, configure } = manager();
  await configure(null, machine, true);
  account.rateLimitResetCredits = { availableCount: 0, credits: [] };
  const light = { rateLimits: account.rateLimits };
  await check(account, 'first');
  for (let n = 0; n < 5; n++) await check(light, 'model-' + n);
  assert.equal(reads.length, 1);
  account.rateLimits.resetScope = 'other';
  await check(light);
  await check(light);
  assert.equal(reads.length, 2);
  account.rateLimits.resetScope = 'account-a';
  t.mock.timers.tick(59999);
  await check(light);
  assert.equal(reads.length, 2);
  t.mock.timers.tick(1);
  await check(light);
  assert.equal(reads.length, 3);
  account.rateLimitResetCredits = { availableCount: 1, credits: [card] };
  assert.equal(await check(account), 'reset');
  assert.equal(reads.length, 4);
});

for (const failure of ['unavailable', 'rejected']) test(`ZCode waits a minute across model switches when inventory is ${failure}`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { manager, account, machine, reads, writes, connection } = autoFixture(t);
  const { check, configure } = manager();
  await configure(null, machine, true);
  const light = { rateLimits: account.rateLimits };
  if (failure === 'rejected') {
    connection.read = () => { throw new Error('Request failed'); };
    await assert.rejects(check(light), /Request failed/);
  } else {
    connection.read = () => ({ ...light, resetMessage: 'ZCode resets unavailable.' });
    await check(light);
  }
  for (let i = 1; i < 10; i++) await check(light, 'model-' + i);
  assert.equal(reads.length, 1);
  connection.read = () => account;
  t.mock.timers.tick(59999);
  await check(light);
  assert.equal(writes.length, 0);
  t.mock.timers.tick(1);
  assert.equal(await check(light), 'reset');
  assert.equal(reads.length, 2);
  assert.equal(writes.length, 1);
});

test('low quota refreshes an empty snapshot, including after a new threshold crossing', async t => {
  const { manager, machine, account, connection, reads, writes } = autoFixture(t);
  const { check, configure } = manager();
  await configure(null, machine, true);
  const empty = { ...account, rateLimitResetCredits: { availableCount: 0, credits: [] } };
  connection.read = () => empty;
  await check(empty);
  await check(empty);
  assert.equal(reads.length, 1);
  await check({ rateLimits: { ...account.rateLimits, primary: { ...account.rateLimits.primary, usedPercent: 60 } } });
  connection.read = () => account;
  assert.equal(await check(empty), 'reset');
  assert.equal(reads.length, 2);
  assert.equal(writes.length, 1);
});

test('disabling during the final ZCode inventory check cancels the spend even if re-enabled', async t => {
  const { manager, machine, account, connection, writes, preferences } = autoFixture(t);
  const { check, configure } = manager();
  const started = Promise.withResolvers(), inventory = Promise.withResolvers();
  const call = connection.call;
  connection.call = (method, ...args) => {
    if (method !== prepare) return call(method, ...args);
    started.resolve();
    return inventory.promise;
  };
  await configure(null, machine, true);
  const result = check(account);
  await started.promise;
  await configure(null, machine, false);
  await configure(null, machine, true);
  inventory.resolve({ outcome: 'prepared', ticket: 'cancelled' });
  assert.equal(await result, 'notSubmitted');
  assert.equal(writes.length, 0);
  assert.equal(preferences.read().zcodeAutoReset[machine].attempts, undefined);
  connection.call = call;
  assert.equal(await check(account), 'reset');
});

test('quota recovery during preparation cancels only the matching account reset', async t => {
  const { manager, machine, account, connection, writes } = autoFixture(t);
  const { check, configure } = manager();
  await configure(null, machine, true);
  const call = connection.call;
  const recovered = { ...account.rateLimits.primary, usedPercent: 0 };
  for (const resetScope of ['account-a', 'account-b']) {
    connection.call = async (method, ...args) => {
      if (method === prepare) await check({ rateLimits: { resetScope, primary: recovered } });
      return call(method, ...args);
    };
    await check(account);
    assert.equal(writes.length, resetScope === 'account-a' ? 0 : 1);
  }
});
