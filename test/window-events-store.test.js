import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UsageLog, isValidWindowResetMs } from '../src/monitor/store.js';
import { ObservedQuotaStore } from '../src/monitor/observed-quota.js';
import { QuotaProbe } from '../src/ops/jobs/quota-probe.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 3, 12);
const RESET = NOW + 5 * HOUR;
const POISON = 1_800_000_000_000_000;
const INIT = { recorded: false, baselineInitialized: true };
const OUT_OF_RANGE = { recorded: false, rejected: 'out_of_range' };
const OUT_OF_ORDER = { recorded: false, rejected: 'out_of_order' };

function openStore(ctx, { onDisk = false, now = () => NOW } = {}) {
  const dir = onDisk ? mkdtempSync(join(tmpdir(), 'window-events-')) : null;
  const open = () => new UsageLog({ file: null, dbFile: dir ? join(dir, 'usage.db') : null, now });
  let store = open();
  ctx.after(() => {
    try { store?.close(); } finally { if (dir) rmSync(dir, { recursive: true, force: true }); }
  });
  return {
    get store() { return store; },
    reopen() {
      store.close();
      store = null;
      store = open();
    },
  };
}

function observe(store, resetAtMs, tsMs = NOW) {
  return store.observeWindowReset({ providerId: 'main', windowKey: '5h', resetAtMs, tsMs });
}

function baseline(store, providerId = 'main', windowKey = '5h') {
  const row = store.db.prepare(`SELECT last_reset_at_ms AS reset, updated_ms AS updated,
    pending_rebase_ms AS pending FROM provider_window_baselines WHERE provider_id = ? AND window_key = ?`)
    .get(providerId, windowKey);
  return row && { ...row };
}

function eventCount(store) {
  return store.db.prepare('SELECT COUNT(*) AS count FROM provider_window_events').get().count;
}

test('first reset baseline survives close and reopen without counting as an event', (ctx) => {
  const db = openStore(ctx, { onDisk: true });
  assert.deepEqual(observe(db.store, RESET), INIT);
  assert.equal(eventCount(db.store), 0);
  db.reopen();
  assert.deepEqual(observe(db.store, RESET + 5 * HOUR, NOW + 1_000), { recorded: true });
  assert.equal(eventCount(db.store), 1);
});

test('jitter advances the watermark but does not creep the baseline', (ctx) => {
  const { store } = openStore(ctx);
  assert.deepEqual(observe(store, RESET), INIT);
  for (const seconds of [30, 55, 59, 60]) {
    assert.deepEqual(observe(store, RESET + seconds * 1_000, NOW + seconds * 1_000), { recorded: false });
  }
  assert.deepEqual(baseline(store), { reset: RESET, updated: NOW + 60_000, pending: null });
  assert.equal(eventCount(store), 0);
  assert.deepEqual(observe(store, RESET + 61_000, NOW + 61_000), { recorded: true });
  assert.equal(eventCount(store), 1);
});

test('duplicate events are idempotent and cleanup retains event history and baselines', (ctx) => {
  let clock = NOW;
  const { store } = openStore(ctx, { now: () => clock });
  const activation = { providerId: 'main', eventType: 'activation', windowKey: '5h', resetAtMs: RESET,
    meta: { model: 'test-model' } };
  assert.equal(store.recordWindowEvent(activation), true);
  assert.equal(store.recordWindowEvent(activation), false);
  assert.deepEqual(observe(store, RESET), INIT);
  assert.deepEqual(observe(store, RESET + 5 * HOUR), { recorded: true });
  assert.deepEqual(observe(store, RESET + 5 * HOUR), { recorded: false });
  store.resetWindowBaseline('main');
  assert.deepEqual(observe(store, RESET), INIT);
  assert.deepEqual(observe(store, RESET + 5 * HOUR), { recorded: false });
  assert.deepEqual(baseline(store), { reset: RESET + 5 * HOUR, updated: NOW, pending: null });
  assert.equal(store.revision, 2);
  assert.equal(eventCount(store), 2);
  assert.equal(store.db.prepare("SELECT meta_json FROM provider_window_events WHERE event_type = 'activation'").get().meta_json,
    JSON.stringify(activation.meta));
  store.record({ ts: new Date(NOW).toISOString(), kind: 'served', providerId: 'main' });
  clock += 100 * DAY;
  assert.equal(store.cleanup(), 1);
  assert.equal(eventCount(store), 2);
  assert.deepEqual(baseline(store), { reset: RESET + 5 * HOUR, updated: NOW, pending: null });
});

test('invalid reset timestamps leave both tables unchanged and recovery survives restart', (ctx) => {
  const db = openStore(ctx, { onDisk: true });
  assert.deepEqual(observe(db.store, RESET), INIT);
  for (const invalid of [null, POISON, 946_684_800_000, NOW - 30 * DAY, NOW + 48 * HOUR + 2]) {
    assert.deepEqual(observe(db.store, invalid, NOW + 1), OUT_OF_RANGE);
  }
  assert.equal(isValidWindowResetMs(NOW - 30 * DAY, '5h', NOW), true);
  assert.equal(isValidWindowResetMs(NOW + 48 * HOUR, '5h', NOW), true);
  assert.equal(isValidWindowResetMs(NOW + 14 * DAY, 'weekly', NOW), true);
  assert.equal(isValidWindowResetMs(NOW + 60 * DAY, '30d', NOW), true);
  assert.equal(isValidWindowResetMs(RESET, 'unknown', NOW), false);
  assert.deepEqual(baseline(db.store), { reset: RESET, updated: NOW, pending: null });
  assert.equal(eventCount(db.store), 0);
  db.reopen();
  assert.deepEqual(observe(db.store, RESET + 5 * HOUR), { recorded: true });
  assert.equal(eventCount(db.store), 1);
});

test('poisoned baseline is only repaired after passing the watermark guard', (ctx) => {
  const { store } = openStore(ctx);
  store.db.prepare('INSERT INTO provider_window_baselines VALUES (?, ?, ?, ?, ?)')
    .run('main', '5h', POISON, NOW, RESET - HOUR);
  assert.deepEqual(observe(store, RESET - 3 * DAY, NOW - 3 * DAY), OUT_OF_ORDER);
  assert.deepEqual(baseline(store), { reset: POISON, updated: NOW, pending: RESET - HOUR });
  assert.deepEqual(observe(store, RESET), { recorded: false, baselineRepaired: true });
  assert.deepEqual(baseline(store), { reset: RESET, updated: NOW, pending: null });
  assert.equal(eventCount(store), 0);
});

test('a replay from Monday cannot alter the baseline observed on Thursday', (ctx) => {
  const { store } = openStore(ctx);
  assert.deepEqual(observe(store, RESET), INIT);
  assert.deepEqual(observe(store, RESET - 3 * DAY, NOW - 3 * DAY), OUT_OF_ORDER);
  assert.deepEqual(observe(store, RESET), { recorded: false });
  assert.deepEqual(baseline(store), { reset: RESET, updated: NOW, pending: null });
  assert.equal(eventCount(store), 0);
});

test('downward rebase requires independent monotonic confirmation and never counts as a reset', (ctx) => {
  const { store } = openStore(ctx);
  const highWater = NOW + 40 * HOUR;
  assert.deepEqual(observe(store, highWater), INIT);
  assert.deepEqual(observe(store, RESET, NOW + 1_000), { recorded: false, rebasePending: true });
  assert.deepEqual(baseline(store), { reset: highWater, updated: NOW + 1_000, pending: RESET });
  assert.deepEqual(observe(store, RESET, NOW + 1_000), { recorded: false, rebasePending: true });
  assert.deepEqual(observe(store, RESET, NOW + 2_000), { recorded: false, baselineRebased: true });
  assert.deepEqual(baseline(store), { reset: RESET, updated: NOW + 2_000, pending: null });
  assert.equal(eventCount(store), 0);
  assert.deepEqual(observe(store, RESET + 5 * HOUR, NOW + 5 * HOUR), { recorded: true });
  assert.equal(eventCount(store), 1);

  store.observeWindowReset({ providerId: 'main', windowKey: 'weekly', resetAtMs: NOW + DAY });
  store.observeWindowReset({ providerId: 'other', windowKey: '5h', resetAtMs: RESET });
  store.resetWindowBaseline('main');
  assert.equal(baseline(store), undefined);
  assert.equal(baseline(store, 'main', 'weekly'), undefined);
  assert.equal(baseline(store, 'other').reset, RESET);
  assert.equal(eventCount(store), 1);
});

test('default window stats query searches the partial covering index', (ctx) => {
  const { store } = openStore(ctx);
  for (let index = 0; index < 500; index++) {
    const tsMs = NOW - 100 * DAY - index * HOUR;
    assert.equal(store.recordWindowEvent({ providerId: 'historical', eventType: 'activation',
      windowKey: '5h', resetAtMs: tsMs + HOUR, tsMs }), true);
  }
  assert.equal(store.recordWindowEvent({ providerId: 'main', eventType: 'activation',
    windowKey: '5h', resetAtMs: RESET }), true);
  store.db.exec('ANALYZE');
  const prepare = store.db.prepare.bind(store.db);
  const spy = ctx.mock.method(store.db, 'prepare', prepare);
  const stats = store.queryWindowStats();
  assert.deepEqual(Object.keys(stats), ['main']);
  assert.equal(stats.main.todayActivations, 1);
  assert.equal(spy.mock.callCount(), 1);
  const [sql] = spy.mock.calls[0].arguments;
  const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(7).fill(NOW - DAY), NOW);
  assert.ok(plan.some(({ detail }) => /SEARCH .* USING (?:COVERING )?INDEX idx_pwe_ok_ts_provider \(ts_ms>\? AND ts_ms<\?\)/.test(detail)),
    JSON.stringify(plan));
});

test('window stats exclude future events in the same local day and include events at now', (ctx) => {
  const { store } = openStore(ctx);
  const now = new Date(2026, 6, 2, 12).getTime();
  const future = new Date(2026, 6, 2, 15).getTime();
  for (const eventType of ['activation', 'window_reset']) {
    for (const tsMs of [now, future]) {
      assert.equal(store.recordWindowEvent({ providerId: 'main', eventType, windowKey: '5h', resetAtMs: tsMs + HOUR, tsMs }), true);
    }
  }
  assert.deepEqual(store.queryWindowStats({ now }), {
    main: { todayActivations: 1, weekActivations: 1, monthActivations: 1, todayResets: 1, weekResets: 1, monthResets: 1 },
  });
});

test('stats use inclusive local midnight, ISO Monday and calendar month boundaries', (ctx) => {
  const { store } = openStore(ctx);
  const localNow = new Date(2026, 6, 2, 12).getTime();
  const todayStart = new Date(2026, 6, 2).getTime();
  const weekStart = new Date(2026, 5, 29).getTime();
  const monthStart = new Date(2026, 6, 1).getTime();
  for (const eventType of ['activation', 'window_reset']) {
    for (const start of [todayStart, weekStart, monthStart]) {
      for (const tsMs of [start - 1, start]) {
        assert.equal(store.recordWindowEvent({ providerId: 'main', eventType, windowKey: '5h',
          resetAtMs: tsMs + HOUR, tsMs }), true);
      }
    }
    assert.equal(store.recordWindowEvent({ providerId: 'main', eventType, windowKey: '5h',
      resetAtMs: localNow + HOUR, tsMs: localNow, ok: false }), true);
  }
  const main = { todayActivations: 1, weekActivations: 5, monthActivations: 3, todayResets: 1, weekResets: 5, monthResets: 3 };
  assert.equal(store.recordWindowEvent({ providerId: 'other', eventType: 'activation', windowKey: '5h',
    resetAtMs: localNow + HOUR, tsMs: localNow }), true);
  assert.deepEqual(store.queryWindowStats({ now: localNow, providerIds: ['main'] }), { main });
  assert.deepEqual(store.queryWindowStats({ now: localNow, providerIds: ['missing'] }), {});
  assert.deepEqual(store.queryWindowStats({ now: localNow, providerIds: [] }), {
    main, other: { todayActivations: 1, weekActivations: 1, monthActivations: 1, todayResets: 0, weekResets: 0, monthResets: 0 },
  });

  const nextWeek = new Date(2026, 6, 6, 12).getTime();
  assert.deepEqual(store.queryWindowStats({ now: nextWeek, providerIds: ['main'] }), {
    main: { todayActivations: 0, weekActivations: 0, monthActivations: 3, todayResets: 0, weekResets: 0, monthResets: 3 },
  });
});

test('QuotaProbe records Codex 5h, weekly and Free 30d advances via the real quota driver', async (ctx) => {
  const { store } = openStore(ctx);
  let clock = NOW;
  let advance = 0;
  const probe = new QuotaProbe({
    providers: [{ id: 'pro', driver: 'codex' }, { id: 'free', driver: 'codex' }],
    registry: new Map(['pro', 'free'].map(id => [id, { runtime: { getAccessToken: async () => id } }])),
    now: () => clock,
    windowEvents: store,
    fetch: async (_input, { headers }) => {
      const free = new Headers(headers).get('authorization') === 'Bearer free';
      return Response.json({ plan_type: free ? 'free' : 'pro', rate_limit: {
        primary_window: { used_percent: 5, limit_window_seconds: free ? 2_592_000 : 18_000,
          reset_at: (NOW + (free ? 30 * DAY : 5 * HOUR) + advance) / 1_000 },
        ...(free ? {} : { secondary_window: { used_percent: 5, limit_window_seconds: 604_800,
          reset_at: (NOW + 7 * DAY + advance) / 1_000 } }),
      } });
    },
  });
  await probe.tick({ force: true });
  assert.equal(eventCount(store), 0);
  assert.equal(baseline(store, 'free', '30d').reset, NOW + 30 * DAY);
  clock += 60_000;
  advance = 5 * HOUR;
  await probe.tick({ force: true });
  const rows = store.db.prepare('SELECT provider_id, window_key, ts_ms FROM provider_window_events ORDER BY provider_id, window_key').all();
  assert.deepEqual(rows.map(({ provider_id, window_key, ts_ms }) => [provider_id, window_key, ts_ms]), [
    ['free', '30d', clock], ['pro', '5h', clock], ['pro', 'weekly', clock],
  ]);
});

test('ObservedQuotaStore records Gemini resets under the canonical provider and uses snapshot timestamps', (ctx) => {
  const { store } = openStore(ctx);
  const quota = new ObservedQuotaStore({ geminiProviderId: 'gemini-personal', windowEvents: store, now: () => NOW + DAY });
  const snap = (fetchedMs, advance) => ({
    fetchedAt: new Date(fetchedMs).toISOString(),
    fiveHour: { resetsAt: new Date(RESET + advance).toISOString() },
    weekly: { resetsAt: new Date(NOW + 7 * DAY + advance).toISOString() },
  });
  assert.equal(quota.set('gemini', snap(NOW, 0), 'mac'), true);
  assert.equal(eventCount(store), 0);
  assert.equal(baseline(store, 'gemini-personal').updated, NOW);
  assert.equal(quota.set('gemini-personal', snap(NOW + HOUR, 5 * HOUR), 'mac'), true);
  assert.equal(quota.set('gemini', snap(NOW, 10 * HOUR)), false);
  assert.equal(quota.latest('gemini-personal').fetchedAt, new Date(NOW + HOUR).toISOString());
  const rows = store.db.prepare('SELECT provider_id, window_key, ts_ms FROM provider_window_events ORDER BY window_key').all();
  assert.deepEqual(rows.map(({ provider_id, window_key, ts_ms }) => [provider_id, window_key, ts_ms]), [
    ['gemini-personal', '5h', NOW + HOUR], ['gemini-personal', 'weekly', NOW + HOUR],
  ]);

  assert.equal(quota.set('another', { fetchedAt: 'invalid', fiveHour: { resetsAt: new Date(RESET).toISOString() },
    weekly: { resetsAt: 'invalid' } }), true);
  assert.deepEqual(baseline(store, 'another'), { reset: RESET, updated: NOW + DAY, pending: null });
  assert.equal(baseline(store, 'another', 'weekly'), undefined);
});
