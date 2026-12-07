// usage-query-plan.test.js — 2026-12-01 查询下推（docs/plan/2026-12-01-dashboard-load-perf.md P0）护栏：
//   ① 新实现与旧「逐行物化」实现对拍（同一份合成数据；含 observed、reported=0、client NULL/''、
//      客户端中断、跨日；在整点 / 半点（UTC+5:30）/ 夏令时三种本地时区下各跑一遍）；
//   ② EXPLAIN QUERY PLAN：看板路径上的查询不得对 usage_records 做全表 SCAN。
// 旧实现以 SQL + JS 原样内联在本文件（legacy*），只作基准，不进生产代码。

import test from 'node:test';
import assert from 'node:assert/strict';
import { UsageLog, UNMARKED_CLIENT, bucketStart } from '../src/monitor/store.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const round6 = (v) => Math.round(v * 1e6) / 1e6;

// 线性定价（与 pricing.costOf 同形：$/Mtok，逐条 round6）
const RATES = { 'glm-5.3': [1, 4, 0.2, 0], 'deepseek-v4': [0.5, 2, 0.1, 0.5], 'claude-opus-5-5': [15, 75, 1.5, 18.75] };
function costOf(usage, model, upstream = model) {
  if (!usage) return null;
  const p = RATES[upstream] ?? RATES[model];
  if (!p) return null;
  return round6((usage.input * p[0] + usage.output * p[1] + usage.cacheRead * p[2] + usage.cacheWrite * p[3]) / 1e6);
}
const priceOf = (r) => costOf(r.usage, r.model, r.upstreamModel);

/** 确定性伪随机（mulberry32），保证每次生成同一份数据。 */
function rng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seed(now) {
  const log = new UsageLog({ now: () => now });
  const r = rng(42);
  const pick = (a) => a[Math.floor(r() * a.length)];
  for (let i = 0; i < 3000; i++) {
    const at = now - Math.floor(r() * 40 * DAY);
    const observed = r() < 0.15;
    const model = observed ? 'claude-opus-5-5' : pick(['glm-5.3', 'deepseek-v4', 'unknown-x']);
    const hasUsage = observed || r() < 0.8;
    const reported = observed || r() < 0.9;
    const ok = r() < 0.7;
    const entry = {
      ts: new Date(at).toISOString(),
      kind: observed ? 'observed' : 'served',
      path: observed ? 'claude-code' : '/v1/chat/completions',
      client: pick(['hindsight', 'kb-service', null, '', 'claude-code']),
      device: pick(['gateway', 'mac-mini', 'nas']),
      providerId: observed ? 'claude' : pick(['glm-primary', 'glm-backup', 'deepseek']),
      model,
      upstreamModel: model,
      ok,
      status: ok ? 200 : 429,
      usage: hasUsage ? { input: Math.floor(r() * 5000), output: Math.floor(r() * 800), cacheRead: Math.floor(r() * 20000), cacheWrite: Math.floor(r() * 300) } : null,
      reported,
      ...(observed ? { eventId: `e${i}` } : {}),
      ...(!ok && r() < 0.3 ? { clientAbort: true } : {}),
    };
    log.record(entry);
  }
  return log;
}

// ── 旧实现（commit 01fa376 之前的 store.js query/queryClients/queryDevices/lastServedByClientDevice）──

function legacyRows(log, q) {
  const params = [q.from.getTime(), q.to.getTime()];
  let where = 'ts_ms >= ? AND ts_ms < ?';
  if (q.provider) {
    const ids = Array.isArray(q.provider) ? q.provider : [q.provider];
    where += ids.length === 1 ? ' AND provider_id = ?' : ` AND provider_id IN (${ids.map(() => '?').join(',')})`;
    params.push(...ids);
  }
  if (q.model) { where += ' AND model = ?'; params.push(q.model); }
  if (q.kind) { where += ' AND kind = ?'; params.push(q.kind); }
  if (q.client === UNMARKED_CLIENT) where += " AND (client IS NULL OR client = '')";
  else if (q.client) { where += ' AND client = ?'; params.push(q.client); }
  return log.db.prepare(`SELECT * FROM usage_records WHERE ${where} ORDER BY ts_ms, id`).all(...params).map((row) => ({
    ts: row.ts, kind: row.kind, client: row.client, model: row.model, upstreamModel: row.upstream_model,
    ok: row.ok == null ? null : row.ok === 1, reported: row.reported === 1, clientAbort: row.client_abort === 1,
    usage: row.has_usage ? { input: Number(row.input), output: Number(row.output), cacheRead: Number(row.cache_read), cacheWrite: Number(row.cache_write) } : null,
  }));
}

function legacyQuery(log, q) {
  const recs = legacyRows(log, q);
  const totals = { requests: 0, ok: 0, failed: 0, clientAborts: 0, unreported: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, cost: 0, costKnown: 0 };
  const bucketMap = new Map();
  const models = new Set();
  for (const r of recs) {
    const observed = r.kind === 'observed';
    if (observed) totals.subscriptionRecords = (totals.subscriptionRecords ?? 0) + 1;
    else totals.requests++;
    if (!observed && r.ok) totals.ok++;
    else if (!observed && r.clientAbort === true) totals.clientAborts++;
    else if (!observed) totals.failed++;
    const u = r.usage;
    if (r.ok && (!u || !r.reported)) totals.unreported++;
    if (u && r.reported) { totals.input += u.input; totals.output += u.output; totals.cacheRead += u.cacheRead; totals.cacheWrite += u.cacheWrite; }
    models.add(r.upstreamModel ?? r.model);
    const c = priceOf(r);
    if (typeof c === 'number') { totals.cost += c; totals.costKnown++; }
    const b = bucketStart(Date.parse(r.ts), q.unit);
    let agg = bucketMap.get(b);
    if (!agg) { agg = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }; bucketMap.set(b, agg); }
    if (observed) agg.usageOnly = true; else agg.requests++;
    if (u && r.reported) { agg.input += u.input; agg.output += u.output; agg.cacheRead += u.cacheRead; agg.cacheWrite += u.cacheWrite; }
    if (typeof c === 'number') agg.cost += c;
  }
  totals.tokens = totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
  const buckets = [];
  const step = q.unit === 'hour' ? HOUR : DAY;
  for (let b = bucketStart(q.from.getTime(), q.unit); b < q.to.getTime(); b += step) {
    const agg = bucketMap.get(b) ?? { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    buckets.push({ t: new Date(b).toISOString(), ...agg });
  }
  const pool = q.status === 'abort' ? recs.filter((r) => r.clientAbort) : recs;
  return { totals, buckets, logs: pool.slice(-(q.logLimit ?? 50)).reverse(), models: [...models], n: recs.length };
}

function legacyQueryClients(log, now, q) {
  const cutoff = now - 90 * DAY;
  const todayStart = bucketStart(now, 'day');
  const tok = 'CASE WHEN has_usage = 1 AND reported = 1 THEN input + output + cache_read + cache_write ELSE 0 END';
  const span = (since) => log.db.prepare(`SELECT client, SUM(kind = 'served') AS requests, SUM(${tok}) AS tokens, MAX(kind = 'observed') AS usageOnly, MAX(ts_ms) AS lastMs, ts
    FROM usage_records WHERE ts_ms >= ? GROUP BY client`).all(since);
  const by = new Map();
  const entry = (c) => { const k = c || null; if (!by.has(k)) by.set(k, { today: { requests: 0, tokens: 0 }, total: { requests: 0, tokens: 0 }, totalAll: { requests: 0, tokens: 0 }, lastSeen: null, usageOnly: false }); return by.get(k); };
  for (const r of span(cutoff)) {
    const c = entry(r.client);
    c.totalAll.requests += Number(r.requests); c.totalAll.tokens += Number(r.tokens);
    // 旧实现的裸列 ts 取自 MAX 行；client NULL 与 '' 两组时后者覆盖前者（旧实现的边界行为），这里取较大者
    if (!c.lastSeen || Date.parse(r.ts) > Date.parse(c.lastSeen)) c.lastSeen = r.ts;
    if (r.usageOnly) c.usageOnly = true;
  }
  for (const r of span(todayStart)) { const c = entry(r.client); c.today.requests += Number(r.requests); c.today.tokens += Number(r.tokens); }
  for (const r of log.db.prepare(`SELECT client, ts_ms, kind = 'served' AS request, ${tok} AS tokens FROM usage_records WHERE ts_ms >= ? AND ts_ms < ?`).all(q.from.getTime(), q.to.getTime())) {
    const c = entry(r.client); c.total.requests += Number(r.request); c.total.tokens += Number(r.tokens);
    const b = bucketStart(Number(r.ts_ms), q.unit);
    c.buckets ??= new Map();
    c.buckets.set(b, (c.buckets.get(b) ?? 0) + Number(r.tokens));
  }
  // 空桶补齐的桶序列（旧实现按固定步长推进；跨夏令时会与本地零点错位——既有行为，见遗留项）
  const keys = [];
  for (let b = bucketStart(q.from.getTime(), q.unit); b < q.to.getTime(); b += q.unit === 'hour' ? HOUR : DAY) keys.push(b);
  for (const c of by.values()) c.bucketTokens = keys.map((k) => c.buckets?.get(k) ?? 0);
  return by;
}

function assertQueryParity(log, q, label) {
  const want = legacyQuery(log, q);
  const got = log.query({ ...q, priceOf });
  const { cost: wCost, ...wRest } = want.totals;
  const { cost: gCost, ...gRest } = got.totals;
  assert.deepEqual(gRest, wRest, `${label}: totals`);
  // cost 口径：逐条 round6 累加 vs 分组求和后 round6 —— 差额上界 = 记录数 × 5e-7
  assert.ok(Math.abs(gCost - wCost) <= want.n * 5e-7 + 1e-9, `${label}: cost ${gCost} vs ${wCost}`);
  assert.equal(got.buckets.length, want.buckets.length, `${label}: bucket count`);
  got.buckets.forEach((b, i) => {
    const w = want.buckets[i];
    assert.equal(b.t, w.t, `${label}: bucket t`);
    for (const k of ['requests', 'input', 'output', 'cacheRead', 'cacheWrite']) assert.equal(b[k], w[k], `${label}: bucket ${b.t} ${k}`);
    assert.equal(!!b.usageOnly, !!w.usageOnly, `${label}: bucket ${b.t} usageOnly`);
    assert.ok(Math.abs(b.cost - w.cost) <= 1e-3, `${label}: bucket ${b.t} cost`);
  });
  assert.deepEqual(got.logs.map((r) => r.ts), want.logs.map((r) => r.ts), `${label}: logs`);
  assert.deepEqual(new Set(got.models), new Set(want.models), `${label}: models`);
}

for (const tz of ['Asia/Shanghai', 'Asia/Kolkata', 'America/New_York']) {
  test(`对拍（TZ=${tz}）：query / queryClients / queryDevices / lastServedByClientDevice 与旧实现一致`, () => {
    const prevTz = process.env.TZ;
    process.env.TZ = tz;
    try {
      // 固定在 2026-11-03（纽约 11-01 刚结束夏令时，40 天窗口跨越 DST 切换）
      const now = Date.parse('2026-11-03T15:20:00Z');
      const log = seed(now);
      const win = (days) => ({ from: new Date(now - days * DAY), to: new Date(now), unit: days > 1 ? 'day' : 'hour' });
      const todayStart = new Date(bucketStart(now, 'day'));
      assertQueryParity(log, { from: todayStart, to: new Date(now), unit: 'hour' }, 'today');
      assertQueryParity(log, win(1), '24h');
      assertQueryParity(log, win(7), '7d');
      assertQueryParity(log, win(30), '30d');
      assertQueryParity(log, { ...win(30), kind: 'served' }, '30d served');
      assertQueryParity(log, { ...win(30), kind: 'observed' }, '30d observed');
      assertQueryParity(log, { ...win(30), provider: ['glm-primary', 'glm-backup'] }, '30d provider[]');
      assertQueryParity(log, { ...win(30), client: UNMARKED_CLIENT }, '30d unmarked');
      assertQueryParity(log, { ...win(30), client: 'hindsight', model: 'glm-5.3' }, '30d client+model');
      assertQueryParity(log, { ...win(7), status: 'abort', logLimit: 200 }, '7d abort');

      // queryClients：today / total / lastSeen 与旧实现一致；totalAll 来自 usage_daily（数据全在保留期内 → 相同）
      const q7 = win(7);
      const want = legacyQueryClients(log, now, q7);
      const got = log.queryClients(q7);
      assert.equal(got.length, want.size);
      for (const c of got) {
        const w = want.get(c.client);
        assert.ok(w, `client ${c.client}`);
        assert.deepEqual({ ...c.today, usageOnly: undefined }, { ...w.today, usageOnly: undefined }, `today ${c.client}`);
        assert.deepEqual({ requests: c.total.requests, tokens: c.total.tokens }, w.total, `total ${c.client}`);
        assert.deepEqual({ requests: c.totalAll.requests, tokens: c.totalAll.tokens }, w.totalAll, `totalAll ${c.client}`);
        assert.equal(!!c.totalAll.usageOnly, w.usageOnly, `usageOnly ${c.client}`);
        assert.equal(c.lastSeen, w.lastSeen, `lastSeen ${c.client}`);
        assert.deepEqual(c.buckets.map((b) => b.tokens), w.bucketTokens, `buckets ${c.client}`);
      }
      // clientsToday 与 queryClients 的 today / lastSeen 同口径
      const lite = new Map(log.clientsToday().map((c) => [c.client, c]));
      for (const c of got) {
        assert.equal(lite.get(c.client)?.lastSeen, c.lastSeen, `clientsToday lastSeen ${c.client}`);
        assert.equal(lite.get(c.client)?.today.tokens, c.today.tokens, `clientsToday today ${c.client}`);
      }

      const wantDev = log.db.prepare(`SELECT device, kind, ts, MAX(ts_ms) AS lastMs, SUM(ts_ms >= ?) AS records7d
        FROM usage_records GROUP BY device, kind ORDER BY lastMs DESC`).all(now - 7 * DAY)
        .map((r) => ({ device: r.device, kind: r.kind, lastSeen: r.ts, records7d: Number(r.records7d) }));
      assert.deepEqual(log.queryDevices(), wantDev);

      const key = (r) => `${r.client}@${r.device}`;
      const wantLast = log.db.prepare("SELECT client, device, MAX(ts_ms) AS ms FROM usage_records WHERE kind = 'served' GROUP BY client, device").all()
        .map((r) => ({ client: r.client, device: r.device, lastSeen: new Date(Number(r.ms)).toISOString() }));
      const sortKey = (a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
      assert.deepEqual([...log.lastServedByClientDevice()].sort(sortKey), wantLast.sort(sortKey));
    } finally {
      if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
    }
  });
}

test('EXPLAIN QUERY PLAN：看板路径查询不对 usage_records 全表 SCAN', () => {
  const now = Date.now();
  const log = seed(now);
  log.db.exec('ANALYZE');
  const seen = [];
  const prepare = log.db.prepare.bind(log.db);
  log.db.prepare = (sql) => { seen.push(sql); return prepare(sql); };
  const w = { from: new Date(now - 7 * DAY), to: new Date(now), unit: 'day' };
  log.query({ ...w, priceOf });
  log.query({ ...w, kind: 'served', client: 'hindsight', status: 'abort', priceOf });
  log.queryClients(w);
  log.queryClients({ ...w, provider: 'glm-primary', model: 'glm-5.3' });
  log.clientsToday();
  log.queryDevices();
  log.lastServedByClientDevice();
  log.db.prepare = prepare;
  const sqls = [...new Set(seen)].filter((s) => /\busage_records\b/.test(s));
  assert.ok(sqls.length >= 8, `captured ${sqls.length} statements`);
  for (const sql of sqls) {
    const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail);
    const full = plan.filter((d) => /^SCAN usage_records\b/.test(d));
    assert.deepEqual(full, [], `全表扫描：\n${sql}\n${plan.join('\n')}`);
  }
});

test('明细已被淘汰的来源（日聚合仍在）不列出：queryClients / clientsToday 与旧口径一致', () => {
  const now = Date.now();
  const log = new UsageLog({ now: () => now });
  const at = (ms, client) => log.record({ ts: new Date(ms).toISOString(), model: 'glm-5.3', providerId: 'glm-primary', client, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, reported: true });
  at(now - 2 * DAY, 'evicted');
  at(now - 1000, 'alive');
  log.db.exec("DELETE FROM usage_records WHERE client = 'evicted'"); // 模拟 maxRecords 淘汰：只删明细，不动日聚合
  const w = { from: new Date(now - 7 * DAY), to: new Date(now), unit: 'day' };
  assert.deepEqual(log.queryClients(w).map((c) => c.client), ['alive']);
  assert.deepEqual(log.clientsToday().map((c) => c.client), ['alive']);
});
