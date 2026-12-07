// window-activator-gemini.test.js — 5h window activation for type:gemini
// (Antigravity 订阅监控伪 provider)。契约与 claude 同构（claim/report 委托真 CLI
// 执行器），差异（2026-12 设计）：执行器是 Mac 采集器（≈5min 轮询拉模式，claim
// 自然窗口放宽到 GEMINI_CLAIM_GRACE_SEC）；锚点存激活器自身状态（quotaProbe 对
// gemini 零知识）；外部权威锚点 = ObservedQuotaStore 快照 5h 桶 resetsAt；窗口未
// 开启（快照无 5h 锚点）时引导激活（bootstrap）；周额度满额（含 disabled 形态）
// 抑制。测试覆盖：引导激活 claim/report、外部锚点置换、失败退避、claim 过期
// 收扫、周额度抑制、geminiModel 未配置、事件重建锚点、stale 快照、领取宽限期。

import test from 'node:test';
import assert from 'node:assert/strict';
import { WindowActivator, restoreAnchorsFromEvents, GEMINI_WINDOW_MS, GEMINI_CLAIM_GRACE_SEC } from '../src/ops/jobs/window-activator.js';
import { EventLog } from '../src/events.js';
import { ObservedQuotaStore } from '../src/monitor/observed-quota.js';

const GEMINI = { id: 'gemini', type: 'gemini', displayName: 'Gemini', models: [] };
const ANCHOR_PAD_MS = 15_000;

function makeQuotaStore(clock, snap = null) {
  const store = new ObservedQuotaStore({ file: null, now: () => clock.t });
  if (snap) setSnapshot(store, clock, snap);
  return store;
}

/** 快照写入（原始扁平形态：fiveHour/weekly/fetchedAt）。resetsAt 传 null 表示窗口未开启。 */
function setSnapshot(store, clock, { fiveHour = null, weekly = { usedPercent: 19, resetsAt: null }, fetchedAtMs = null, accountEpoch } = {}) {
  store.set('gemini', {
    fiveHour,
    weekly,
    groups: [],
    fetchedAt: new Date(fetchedAtMs ?? clock.t).toISOString(),
    accountEpoch,
  });
}

test('quota epoch switches invalidate the catalog and fence late claims', async () => {
  const clock = { t: 1_000_000_000 };
  const store = makeQuotaStore(clock, { accountEpoch: 'epoch-a' });
  const activator = makeActivator(clock, store, new EventLog());
  const claimA = { accountEpoch: 'epoch-a', modelsStatus: 'fresh', models: ['gemini-a'] };
  await activator.claim('gemini', claimA);
  assert.deepEqual(activator.getCliCatalog('gemini'), { accountEpoch: 'epoch-a', models: claimA.models, status: 'fresh', fetchedAtMs: clock.t, updatedAt: clock.t });

  clock.t++;
  setSnapshot(store, clock, { accountEpoch: 'epoch-b' });
  const pending = { accountEpoch: 'epoch-b', models: [], status: 'unavailable', updatedAt: null };
  assert.deepEqual(activator.snapshot().gemini.cliCatalog, pending);
  await activator.claim('gemini', claimA);
  assert.deepEqual(activator.getCliCatalog('gemini'), pending);
  await activator.claim('gemini', { accountEpoch: 'epoch-b', modelsStatus: 'empty' });
  await activator.claim('gemini', claimA);
  const empty = { ...pending, status: 'empty', fetchedAtMs: clock.t, updatedAt: clock.t };
  assert.deepEqual(activator.getCliCatalog('gemini'), empty);
  assert.equal((await activator.claim('gemini', { accountEpoch: 'raw@example.com' })).status, 400);
  assert.equal((await activator.claim('gemini', { modelsStatus: 'unknown' })).status, 400);
  assert.deepEqual(activator.getCliCatalog('gemini'), empty);
});

test('Gemini rejects a stale claim when activation is due and drops an in-flight result across an epoch switch', async () => {
  const clock = { t: 1_000_000_000 };
  const store = makeQuotaStore(clock, { accountEpoch: 'epoch-a' });
  const events = new EventLog();
  const activator = makeActivator(clock, store, events);
  await activator.tick();
  clock.t += 5_000;
  assert.deepEqual(await activator.claim('gemini', { accountEpoch: 'epoch-old', models: ['gemini-old'] }),
    { due: false, reason: 'stale_account_epoch' });
  assert.equal(activator.hasInFlightClaim('gemini'), false);
  const live = await activator.claim('gemini', { accountEpoch: 'epoch-a' });
  assert.equal(live.due, true, 'epoch-bound claim (gateway latestEpoch === incoming) proceeds');
  clock.t++;
  setSnapshot(store, clock, { accountEpoch: 'epoch-b' });
  assert.deepEqual(await activator.report('gemini', live.claimId, { ok: true }),
    { ok: true, accepted: false, reason: 'stale_account_epoch' });
  assert.equal(activator.hasInFlightClaim('gemini'), false);
  assert.deepEqual(events.list({ type: 'activation' }), []);
  await activator.tick();
  assert.notEqual(activator.snapshot().gemini.pendingReset?.src, 'local');
});

test('F-16: 网关已 epoch 绑定 → 无 accountEpoch 的 legacy claim 拒绝；未绑定 claim 的回报在网关获得 epoch 后拒收', async () => {
  // 场景一：网关已有 latestEpoch，旧式采集器不带 accountEpoch → 拒绝（绝不回填 latestEpoch）
  const clock = { t: 1_000_000_000 };
  const store = makeQuotaStore(clock, { accountEpoch: 'epoch-a' });
  const events = new EventLog();
  const activator = makeActivator(clock, store, events);
  await activator.tick();
  clock.t += 5_000;
  assert.deepEqual(await activator.claim('gemini'), { due: false, reason: 'stale_account_epoch' });
  assert.equal(activator.hasInFlightClaim('gemini'), false);
  assert.deepEqual(events.list({ type: 'activation' }), []);

  // 场景二：claim 发出时双方都无 epoch（accountEpoch: null），回报到达时网关已获得
  // epoch → 拒收入账（绝不给未知账号锚定窗口）
  const clock2 = { t: 1_000_000_000 };
  const store2 = makeQuotaStore(clock2, { fiveHour: null });
  const events2 = new EventLog();
  const activator2 = makeActivator(clock2, store2, events2);
  await activator2.tick();
  clock2.t += 5_000;
  const live = await activator2.claim('gemini');
  assert.equal(live.due, true);
  clock2.t++;
  setSnapshot(store2, clock2, { fiveHour: null, accountEpoch: 'epoch-new' });
  assert.deepEqual(await activator2.report('gemini', live.claimId, { ok: true }),
    { ok: true, accepted: false, reason: 'stale_account_epoch' });
  assert.equal(activator2.hasInFlightClaim('gemini'), false);
  assert.deepEqual(events2.list({ type: 'activation' }), []);
});

test('F-20: 目录 24h TTL 以发现时刻 fetchedAtMs 为基准 —— 反复重发同一份 stale 目录拿不回寿命', async () => {
  const clock = { t: 1_800_000_000_000 };
  const store = makeQuotaStore(clock, { fiveHour: { usedPercent: 3, resetsAt: new Date(clock.t + 3_600_000).toISOString() } });
  const activator = makeActivator(clock, store, new EventLog());
  const t0 = clock.t;
  await activator.claim('gemini', { models: ['gemini-4-hydrogen-low'], modelsStatus: 'fresh', modelsFetchedAtMs: t0 });
  assert.equal(activator.getCliCatalog('gemini').status, 'fresh');
  // 12h 后：采集器 models CLI 失败退避，按 stale 重发同一份 fetchedAtMs = t0 的目录
  clock.t += 12 * 3_600_000;
  await activator.claim('gemini', { models: ['gemini-4-hydrogen-low'], modelsStatus: 'stale', modelsFetchedAtMs: t0 });
  assert.equal(activator.getCliCatalog('gemini').status, 'stale');
  // 又过 13h（距真实发现 25h > 24h TTL）：updatedAt 虽被重发刷新，目录照样过期
  clock.t += 13 * 3_600_000;
  await activator.claim('gemini', { models: ['gemini-4-hydrogen-low'], modelsStatus: 'stale', modelsFetchedAtMs: t0 });
  assert.deepEqual(activator.getCliCatalog('gemini'),
    { accountEpoch: null, fetchedAtMs: t0, models: [], status: 'unavailable', updatedAt: null });
});

test('disabled Gemini activation still records a catalog and preserves a newer empty discovery', async () => {
  const clock = { t: 1_000_000_000 };
  const accountEpoch = 'epoch-a';
  const store = makeQuotaStore(clock, { accountEpoch });
  const activator = makeActivator(clock, store, new EventLog(), { enabled: false });
  const fetchedAtMs = clock.t - 10;
  assert.deepEqual(await activator.claim('gemini', { accountEpoch, modelsStatus: 'empty', modelsFetchedAtMs: fetchedAtMs }),
    { due: false, reason: 'disabled' });
  const expected = { accountEpoch, models: [], status: 'empty', fetchedAtMs, updatedAt: clock.t };
  clock.t++;
  await activator.claim('gemini', { accountEpoch, models: ['gemini-old'], modelsFetchedAtMs: fetchedAtMs - 1 });
  assert.deepEqual(activator.snapshot().gemini.cliCatalog, expected);
  assert.equal((await activator.claim('gemini', { accountEpoch, modelsFetchedAtMs: 'bad' })).status, 400);
});

/** 网关侧绝不自发 gemini 请求（无凭据、不碰 language server）：任何 fetch 调用都是回归。 */
function forbidFetch() {
  return async (url) => {
    throw new Error(`gateway must not send gemini activation HTTP itself: ${url}`);
  };
}

function makeActivator(clock, observedQuota, events, activate = {}) {
  return new WindowActivator({
    providers: [GEMINI],
    jobs: { activate: { geminiModel: 'gemini-4-hydrogen-low', delaySec: 60, prompt: 'say ok', ...activate } },
    quotaProbe: null, // gemini 伪 provider：探测渠道零知识（回归即失败——不能去 quotaProbe 拿状态）
    events,
    observedQuota,
    fetch: forbidFetch(),
    now: () => clock.t,
  });
}

test('gemini bootstrap：无窗口时引导激活 → 采集器领取 → 回报成功锚定下一窗口', async () => {
  const clock = { t: 1_000_000_000 };
  const store = makeQuotaStore(clock, { fiveHour: null }); // 窗口从未开启
  const events = new EventLog();
  const activator = makeActivator(clock, store, events);

  await activator.tick();
  // 引导锚点 = now；本 tick 不开火（t <= resetMs），等执行器领取（拉模式下领取
  // 至少隔一个采集周期，这里推进 5s 模拟）
  clock.t += 5_000;
  const claim = await activator.claim('gemini');
  assert.equal(claim.due, true);
  assert.equal(claim.task, 'activate');
  assert.equal(claim.model, 'gemini-4-hydrogen-low');
  assert.equal(claim.prompt, 'say ok');
  assert.equal(claim.timeoutSec, 90);
  assert.match(claim.claimId, /^gm-/);
  assert.equal(claim.resetFor, new Date(clock.t - 5_000).toISOString());

  // 领取后：在途回合幂等（重复领取拒绝）
  const dup = await activator.claim('gemini');
  assert.equal(dup.due, false);
  assert.equal(dup.reason, 'claim in flight');
  assert.equal(activator.snapshot().gemini.claim.expiresAt, new Date(clock.t + 120_000).toISOString());

  // 回报成功 → activation 事件（runner: collector-cli，无 max_tokens 帽字段）+ 本地锚点
  const reported = await activator.report('gemini', claim.claimId, { ok: true, status: 0, durationMs: 4200 });
  assert.deepEqual(reported, { ok: true, accepted: true, recorded: true });
  const events1 = events.list({ type: 'activation', limit: 10 });
  assert.equal(events1.length, 1);
  assert.equal(events1[0].providerId, 'gemini');
  assert.equal(events1[0].ok, true);
  assert.equal(events1[0].model, 'gemini-4-hydrogen-low');
  assert.equal(events1[0].runner, 'collector-cli');
  assert.equal('maxTokens' in events1[0], false);
  assert.equal(events1[0].durationMs, 4200);

  // 下一窗口锚点 = 成功时刻 + 5h + 15s（本地推算，tick 换入 pending；快照视图出 ISO）
  clock.t += 10_000;
  await activator.tick();
  const snap = activator.snapshot().gemini;
  assert.equal(snap.active, true);
  assert.equal(snap.pendingReset.src, 'local');
  assert.equal(snap.pendingReset.resetsAt, new Date(clock.t - 10_000 + GEMINI_WINDOW_MS + ANCHOR_PAD_MS).toISOString());
  // 未到点不可领取，响应带 dueAt
  const early = await activator.claim('gemini');
  assert.equal(early.due, false);
  assert.equal(early.reason, 'not yet reset');
  assert.equal(early.dueAt, snap.pendingReset.resetsAt);

  // 旧重复回报（同 claimId）被忽略，不产生第二事件
  assert.equal((await activator.report('gemini', claim.claimId, { ok: true })).accepted, false);
  assert.equal(events.list({ type: 'activation', limit: 10 }).length, 1);
});

test('gemini 快照 5h resetsAt 外部锚点：置换本地推算、引导未开启窗口', async () => {
  const clock = { t: 1_000_000_000 };
  const store = makeQuotaStore(clock, {
    fiveHour: { usedPercent: 3, resetsAt: new Date(clock.t + 3_600_000).toISOString() },
  });
  const events = new EventLog();
  const activator = makeActivator(clock, store, events);

  await activator.tick();
  // 外部锚点换入 pending（快照窗口 3h 未到期；快照视图出 ISO）
  let snap = activator.snapshot().gemini;
  assert.equal(snap.pendingReset.src, 'external');
  assert.equal(snap.pendingReset.resetsAt, new Date(clock.t + 3_600_000).toISOString());
  assert.equal((await activator.claim('gemini')).due, false);

  // 到点 → 领取 → 回报成功 → 本地锚点兜底（外部快照不再报告新窗口时）
  clock.t += 3_600_000 + 10_000;
  const claim = await activator.claim('gemini');
  assert.equal(claim.due, true);
  assert.equal(claim.resetFor, new Date(activator.snapshot().gemini.pendingReset.resetsAt).toISOString());
  await activator.report('gemini', claim.claimId, { ok: true, status: 0 });
  // 成功后的本地锚点更晚（5h+15s）：外部值不置换（保守取大），链不受影响
  await activator.tick();
  snap = activator.snapshot().gemini;
  assert.equal(snap.pendingReset.resetsAt, new Date(clock.t + GEMINI_WINDOW_MS + ANCHOR_PAD_MS).toISOString());
});

test('gemini 失败退避：失败 → backoff 内拒绝领取 → 退避期满重试 → 成功续链', async () => {
  const clock = { t: 1_000_000_000 };
  const store = makeQuotaStore(clock, { fiveHour: null });
  const events = new EventLog();
  const activator = makeActivator(clock, store, events);

  await activator.tick();
  clock.t += 5_000;
  const claim = await activator.claim('gemini');
  await activator.report('gemini', claim.claimId, { ok: false, status: 1, error: 'agy exited 1' });
  // 事件记录失败（status + error 载荷）
  const failureEvent = events.list({ type: 'activation', limit: 10 })[0];
  assert.equal(failureEvent.ok, false);
  assert.equal(failureEvent.status, 1);
  assert.equal(failureEvent.error, 'agy exited 1');

  // 引导锚点已过期但处于失败重试窗口（giveUp 900s 内）；退避（backoffStart 120s）内拒绝
  const blocked = await activator.claim('gemini');
  assert.equal(blocked.due, false);
  assert.equal(blocked.reason, 'backoff');
  assert.equal(blocked.dueAt, new Date(clock.t + 120_000).toISOString());

  // 退避期满 → 可再领取（重试窗口内 attempts 累计）
  clock.t += 120_000;
  const retry = await activator.claim('gemini');
  assert.equal(retry.due, true);
  await activator.report('gemini', retry.claimId, { ok: true, status: 0 });
  const okEvent = events.list({ type: 'activation', limit: 10 })[0]; // list 新→旧：[0] = 最新
  assert.equal(okEvent.attempt, 2);
  assert.equal(okEvent.ok, true);
  // 成功 → 本地锚点续链
  await activator.tick();
  assert.equal(activator.snapshot().gemini.pendingReset.resetsAt, new Date(clock.t + GEMINI_WINDOW_MS + ANCHOR_PAD_MS).toISOString());
});

test('gemini claim TTL 过期：tick 收扫为失败并退避（执行器死亡/失联自愈）', async () => {
  const clock = { t: 1_000_000_000 };
  const store = makeQuotaStore(clock, { fiveHour: null });
  const events = new EventLog();
  const activator = makeActivator(clock, store, events);

  await activator.tick();
  clock.t += 5_000;
  const claim = await activator.claim('gemini');
  // TTL = 90 + 30 = 120s；到期前 tick 不动
  clock.t += 60_000;
  await activator.tick();
  assert.equal(activator.snapshot().gemini.claim.id, claim.claimId);

  // 过期 → 收扫：activation 事件（失败）、退避、清锁
  clock.t += 61_000;
  await activator.tick();
  const snap = activator.snapshot().gemini;
  assert.equal(snap.claim, null);
  const expired = events.list({ type: 'activation', limit: 10 })[0];
  assert.equal(expired.ok, false);
  assert.equal(expired.error, 'executor claim expired (no result within 120s)');
  // 迟到的回报不再入账（claim 已被收扫）
  assert.equal((await activator.report('gemini', claim.claimId, { ok: true })).accepted, false);
});

test('gemini 周额度满额抑制：usedPercent>=100 与 disabled 两种形态同一次抑制', async () => {
  const clock = { t: 1_000_000_000 };
  const weeklyReset = new Date(clock.t + 48 * 3_600_000).toISOString();
  const store = makeQuotaStore(clock, {
    fiveHour: { usedPercent: 3, resetsAt: new Date(clock.t - 60_000).toISOString() },
    weekly: { usedPercent: 100, resetsAt: weeklyReset },
  });
  const events = new EventLog();
  const activator = makeActivator(clock, store, events);

  await activator.tick();
  // claim：抑制（带 resumesAt）；tick：activation_skipped 事件（同周期只记一条）
  const blocked = await activator.claim('gemini');
  assert.equal(blocked.due, false);
  assert.equal(blocked.reason, 'quota_exhausted');
  assert.equal(blocked.resumesAt, weeklyReset);
  assert.ok(events.list({ type: 'activation_skipped', limit: 10 }).some((e) => e.providerId === 'gemini'));

  // disabled 形态（周额度尽时官方把 5h 桶标 disabled；usedPercent 未知 → null）
  setSnapshot(store, clock, {
    fiveHour: { usedPercent: null, resetsAt: null, disabled: true },
    weekly: { usedPercent: null, resetsAt: weeklyReset },
  });
  clock.t += 60_000;
  await activator.tick();
  const blocked2 = await activator.claim('gemini');
  assert.equal(blocked2.reason, 'quota_exhausted');

  // 周额度重置 → 恢复（无窗口 → 引导激活；推5s 避开引导锚点与领取同刻的等号边界）
  setSnapshot(store, clock, { fiveHour: null, weekly: { usedPercent: 0, resetsAt: new Date(clock.t + 7 * 86_400_000).toISOString() } });
  clock.t += 65_000;
  await activator.tick();
  clock.t += 5_000;
  assert.equal((await activator.claim('gemini')).due, true);
});

test('geminiModel 未配置 → 不激活（active:false with reason），claim 拒绝', async () => {
  const clock = { t: 1_000_000_000 };
  const store = makeQuotaStore(clock, { fiveHour: null });
  const events = new EventLog();
  const activator = makeActivator(clock, store, events, { geminiModel: null });

  await activator.tick();
  const snap = activator.snapshot().gemini;
  assert.equal(snap.active, false);
  assert.equal(snap.reason, 'no activation model configured for gemini');
  const claim = await activator.claim('gemini');
  assert.equal(claim.due, false);
  assert.equal(claim.reason, 'activation not configured');
});

test('gemini restoreAnchorsFromEvents：重启后从事件重建锚点续链（quotaProbe 零知识路径）', async () => {
  const clock = { t: 1_000_000_000 };
  // 最近 1h 内有一次成功激活事件
  const events = new EventLog();
  events.record('activation', { providerId: 'gemini', model: 'gemini-4-hydrogen-low', ok: true, ts: new Date(clock.t - 3_600_000).toISOString() });
  const store = makeQuotaStore(clock);
  const activator = makeActivator(clock, store, events);
  restoreAnchorsFromEvents({ providers: [GEMINI], quotaProbe: null, activator, events, now: () => clock.t });

  await activator.tick();
  const snap = activator.snapshot().gemini;
  assert.equal(snap.active, true);
  assert.equal(snap.pendingReset.resetsAt, new Date(clock.t - 3_600_000 + GEMINI_WINDOW_MS + ANCHOR_PAD_MS).toISOString());
  assert.equal((await activator.claim('gemini')).due, false); // 未到点

  // 事件过旧（> 窗口长）→ 不重建
  const events2 = new EventLog();
  events2.record('activation', { providerId: 'gemini', ok: true, ts: new Date(clock.t - GEMINI_WINDOW_MS - 60_000).toISOString() });
  const activator2 = makeActivator(clock, store, events2);
  restoreAnchorsFromEvents({ providers: [GEMINI], quotaProbe: null, activator: activator2, events: events2, now: () => clock.t });
  await activator2.tick();
  assert.equal(activator2.snapshot().gemini.pendingReset, null);
});

test('gemini stale 快照：不引导激活（引导需新鲜数据），外部锚点照常采纳', async () => {
  const clock = { t: 1_000_000_000 };
  const store = makeQuotaStore(clock, { fiveHour: null, fetchedAtMs: clock.t - 46 * 60_000 }); // stale（>45min）
  const events = new EventLog();
  const activator = makeActivator(clock, store, events);

  await activator.tick();
  assert.equal(activator.snapshot().gemini.pendingReset, null); // stale 不引导
  assert.equal((await activator.claim('gemini')).due, false);

  // stale 但有未来 resetsAt → 外部锚点照常采纳（滞留数据最多晚一轮，不会错误提前）
  setSnapshot(store, clock, {
    fiveHour: { usedPercent: 3, resetsAt: new Date(clock.t + 2 * 3_600_000).toISOString() },
    fetchedAtMs: clock.t - 46 * 60_000,
  });
  await activator.tick();
  assert.equal(activator.snapshot().gemini.pendingReset.src, 'external');
});

test('gemini 领取宽限期：5min 采集节奏下一个周期内可领（GEMINI_CLAIM_GRACE_SEC），超窗拒绝', async () => {
  const clock = { t: 1_000_000_000 };
  const store = makeQuotaStore(clock, { fiveHour: null });
  const events = new EventLog();
  const activator = makeActivator(clock, store, events);

  await activator.tick(); // bootstrap 锚点 = t0
  const t0 = clock.t;
  // 一个采集周期后（5min = 300s < grace 330s）仍可领取
  clock.t = t0 + 300_000;
  const late = await activator.claim('gemini');
  assert.equal(late.due, true);
  await activator.report('gemini', late.claimId, { ok: true, status: 0 });

  // 下一窗口锚点未处理场景：超过 grace（无失败 → 无重试窗）→ window passed
  await activator.tick();
  const anchor = Date.parse(activator.snapshot().gemini.pendingReset.resetsAt);
  clock.t = anchor + (GEMINI_CLAIM_GRACE_SEC + 60) * 1000;
  const passed = await activator.claim('gemini');
  assert.equal(passed.due, false);
  assert.equal(passed.reason, 'window passed');
});

test('gemini cold claim validates the CLI catalog, leases atomically and persists activation', async () => {
  const clock = { t: 1_800_000_000_000 };
  const resetMs = clock.t - 5_000;
  const observedQuota = makeQuotaStore(clock, { fiveHour: { usedPercent: 1, resetsAt: new Date(resetMs).toISOString() } });
  const provider = { ...GEMINI, activation: { model: 'auto' } };
  const events = new EventLog();
  const windowEvents = [];
  const make = () => new WindowActivator({
    providers: [provider], observedQuota, events, now: () => clock.t, fetch: forbidFetch(),
    pricing: { costFor: model => model === 'gemini-4-hydrogen' ? { input: 1, output: 1 } : null },
    windowEvents: { recordWindowEvent: event => windowEvents.push(event) },
  });
  const invalid = make();
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await invalid.claim(provider.id, { models: ['gemini-audio-example'] });
    assert.equal(response.reason, 'activation_model_invalid');
    assert.equal(response.detail, 'pricing_unavailable');
  }
  assert.equal(events.list({ type: 'activation_model_invalid' }).length, 1);
  assert.deepEqual(invalid.snapshot().gemini.modelInvalid, { model: null, reason: 'pricing_unavailable' });
  const activator = make();
  const body = { models: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low'] };
  const results = await Promise.all([activator.claim(provider.id, body), activator.claim(provider.id, body)]);
  const claim = results.find(result => result.due);
  assert.equal(results.filter(result => result.due).length, 1);
  assert.equal(results.find(result => !result.due).reason, 'claim in flight');
  assert.equal(claim.model, 'gemini-4-hydrogen-low');
  await activator.report(provider.id, claim.claimId, { ok: true });
  assert.deepEqual(windowEvents, [{ providerId: provider.id, eventType: 'activation', windowKey: '5h',
    resetAtMs: resetMs, tsMs: clock.t, ok: true, meta: { model: claim.model } }]);
});

test('gemini only the claiming device can report its lease', async () => {
  const clock = { t: 1_800_000_000_000 };
  const store = makeQuotaStore(clock, { fiveHour: { resetsAt: new Date(clock.t - 5_000).toISOString() } });
  const events = new EventLog();
  const activator = makeActivator(clock, store, events);
  const owner = { authRole: 'collector', device: 'runner-a' };
  const other = { authRole: 'collector', device: 'runner-b' };
  const claim = await activator.claim(GEMINI.id, {}, owner);
  assert.equal(claim.due, true);
  const inFlight = { due: false, reason: 'claim in flight', claimExpiresAt: new Date(clock.t + 120_000).toISOString() };
  assert.deepEqual(await activator.claim(GEMINI.id, {}, other), inFlight);
  assert.deepEqual(await activator.report(GEMINI.id, claim.claimId, { ok: true }, other),
    { ok: false, accepted: false, recorded: false, reason: 'claim device mismatch' });
  assert.deepEqual(events.list({ type: 'activation' }), []);
  assert.deepEqual(await activator.claim(GEMINI.id, {}, other), inFlight);
  assert.deepEqual(await activator.report(GEMINI.id, claim.claimId, { ok: true }, owner),
    { ok: true, accepted: true, recorded: true });
});

test('gemini re-arms an expired unattempted bootstrap when the collector returns', async () => {
  const clock = { t: 1_800_000_000_000 };
  const store = makeQuotaStore(clock, { fiveHour: null });
  const activator = makeActivator(clock, store, new EventLog());
  await activator.tick();
  assert.deepEqual(activator.snapshot().gemini.pendingReset, { resetsAt: new Date(clock.t).toISOString(), src: 'bootstrap' });

  clock.t += GEMINI_CLAIM_GRACE_SEC * 1000 + 1;
  setSnapshot(store, clock, { fiveHour: null });
  const rearmedAt = new Date(clock.t).toISOString();
  assert.equal((await activator.claim(GEMINI.id)).reason, 'not yet reset');
  clock.t += 5_000;
  const claim = await activator.claim(GEMINI.id);
  assert.equal(claim.due, true);
  assert.equal(claim.resetFor, rearmedAt);
});

test('gemini validates models beyond index 200 and clears the CLI catalog on overflow or expiry', async () => {
  const clock = { t: 1_800_000_000_000 };
  const reset = () => ({ fiveHour: { resetsAt: new Date(clock.t - 5_000).toISOString() } });
  const store = makeQuotaStore(clock, reset());
  const make = () => makeActivator(clock, store, new EventLog());
  const model = 'gemini-4-hydrogen-low';
  const others = Array.from({ length: 201 }, (_, index) => `gemini-example-${index}`);
  const claim = await make().claim(GEMINI.id, { models: [...others, model] });
  assert.equal(claim.due, true);
  assert.equal(claim.model, model);

  const overflow = make();
  assert.equal((await overflow.claim(GEMINI.id, { models: others })).detail, 'model not in CLI catalog');
  assert.equal((await overflow.claim(GEMINI.id)).detail, 'model not in CLI catalog');
  assert.equal((await overflow.claim(GEMINI.id, { modelsOverflow: true })).due, true);

  const expired = make();
  assert.equal((await expired.claim(GEMINI.id, { models: others })).detail, 'model not in CLI catalog');
  clock.t += 24 * 60 * 60 * 1000 + 1;
  setSnapshot(store, clock, reset());
  assert.equal((await expired.claim(GEMINI.id)).due, true);
});

test('gemini disable wins against a cold claim', async () => {
  const clock = { t: 1_800_000_000_000 };
  const store = makeQuotaStore(clock, { fiveHour: { usedPercent: 1, resetsAt: new Date(clock.t - 5_000).toISOString() } });
  const activator = makeActivator(clock, store, new EventLog());
  const pending = activator.claim(GEMINI.id);
  activator.updateProviders([{ ...GEMINI, enabled: false }]);
  assert.deepEqual(await pending, { status: 404, body: { error: 'unknown or non-delegated provider' } });
  assert.equal(activator.hasInFlightClaim(GEMINI.id), false);
});
