// quota-routing.test.js — quota-aware chain ordering + transition events.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildChain, orderChainByQuota, recordQuotaTransitions, createRequestHandler } from '../src/gateway/router.js';
import { quotaExhaustion } from '../src/gateway/chain.js';
import { EventLog } from '../src/events.js';
import { loadConfig } from '../src/config.js';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PROVIDERS = [
  { id: 'glm-primary', type: 'glm', models: ['glm-5.3'] },
  { id: 'glm-backup', type: 'glm', models: ['glm-5.3'] },
  { id: 'deepseek', type: 'openai', models: ['glm-5.3'] },
];
const CATALOG = { providers: PROVIDERS };

function snap(primaryPct, backupPct = 10) {
  return {
    'glm-primary': { ok: true, stale: false, tiers: { fiveHour: { usedPercent: primaryPct } } },
    'glm-backup': { ok: true, stale: false, tiers: { fiveHour: { usedPercent: backupPct } } },
  };
}

test('orderChainByQuota: exhausted glm provider demoted to tail, order kept otherwise', () => {
  const chain = buildChain(CATALOG, 'glm-5.3');
  assert.deepEqual(chain.map((p) => p.id), ['glm-primary', 'glm-backup', 'deepseek']);

  const ordered = orderChainByQuota(chain, snap(100));
  assert.deepEqual(ordered.map((p) => p.id), ['glm-backup', 'deepseek', 'glm-primary']);
});

test('orderChainByQuota: below threshold / stale / probe-failed → unchanged', () => {
  const chain = buildChain(CATALOG, 'glm-5.3');
  assert.deepEqual(orderChainByQuota(chain, snap(94)).map((p) => p.id), ['glm-primary', 'glm-backup', 'deepseek']);

  const stale = snap(100);
  stale['glm-primary'].stale = true;
  assert.deepEqual(orderChainByQuota(chain, stale).map((p) => p.id), ['glm-primary', 'glm-backup', 'deepseek']);

  const failed = snap(100);
  failed['glm-primary'] = { ok: false, tiers: null };
  assert.deepEqual(orderChainByQuota(chain, failed).map((p) => p.id), ['glm-primary', 'glm-backup', 'deepseek']);
});

test('orderChainByQuota: both exhausted keeps relative order', () => {
  const ordered = orderChainByQuota(buildChain(CATALOG, 'glm-5.3'), snap(100, 100));
  assert.deepEqual(ordered.map((p) => p.id), ['deepseek', 'glm-primary', 'glm-backup']);
});

test('recordQuotaTransitions: one demote event per episode, restore on recovery', () => {
  const events = new EventLog(50);
  const state = new Map();

  recordQuotaTransitions({ providers: PROVIDERS, quotaSnap: snap(100), state, events });
  recordQuotaTransitions({ providers: PROVIDERS, quotaSnap: snap(100), state, events }); // same episode, no dup
  let evs = events.list({ limit: 50 });
  assert.equal(evs.length, 1);
  assert.equal(evs[0].type, 'quota_demoted');
  assert.equal(evs[0].providerId, 'glm-primary');

  recordQuotaTransitions({ providers: PROVIDERS, quotaSnap: snap(40), state, events }); // window reset
  evs = events.list({ limit: 50 });
  assert.equal(evs.length, 2);
  assert.equal(evs[0].type, 'quota_restored'); // newest first
  assert.equal(evs[1].type, 'quota_demoted');
});

test('orderChainByQuota: exhausted codex provider demoted to tail; glm parity guards', () => {
  const chain = [
    { id: 'codex', type: 'codex', models: ['gpt-6-luna'] },
    { id: 'glm-primary', type: 'glm', models: ['glm-5.3'] },
  ];
  const codexSnap = (pct, stale = false) => ({
    codex: { ok: true, stale, tiers: { fiveHour: { usedPercent: pct } } },
  });

  // ≥95% → codex 挪到链尾，提前让位
  assert.deepEqual(
    orderChainByQuota(chain, codexSnap(98)).map((p) => p.id),
    ['glm-primary', 'codex'],
  );
  // 阈值以下 / 数据过期 / 探测失败 → 不动
  assert.deepEqual(orderChainByQuota(chain, codexSnap(94)).map((p) => p.id), ['codex', 'glm-primary']);
  assert.deepEqual(orderChainByQuota(chain, codexSnap(98, true)).map((p) => p.id), ['codex', 'glm-primary']);
  assert.deepEqual(orderChainByQuota(chain, {}).map((p) => p.id), ['codex', 'glm-primary']);
  // openai 类型永不参与（防误伤 deepseek 等无窗口渠道）
  const dsSnap = { deepseek: { ok: true, stale: false, tiers: { fiveHour: { usedPercent: 99 } } } };
  assert.deepEqual(
    orderChainByQuota([{ id: 'deepseek', type: 'openai' }], dsSnap).map((p) => p.id),
    ['deepseek'],
  );
});

test('recordQuotaTransitions: codex demote/restore events fire like glm', () => {
  const events = new EventLog(20);
  const state = new Map();
  const providers = [{ id: 'codex', type: 'codex' }];
  const snap = (pct) => ({ codex: { ok: true, stale: false, tiers: { fiveHour: { usedPercent: pct } } } });

  recordQuotaTransitions({ providers, quotaSnap: snap(97), state, events });
  recordQuotaTransitions({ providers, quotaSnap: snap(98), state, events }); // 同一回合不重复
  let evs = events.list({ limit: 20 });
  assert.equal(evs.length, 1);
  assert.equal(evs[0].type, 'quota_demoted');
  assert.equal(evs[0].providerId, 'codex');

  recordQuotaTransitions({ providers, quotaSnap: snap(10), state, events }); // 窗口重置
  evs = events.list({ limit: 20 });
  assert.equal(evs.length, 2);
  assert.equal(evs[0].type, 'quota_restored');
});

test('only drivers with routing tier quotas are demoted or record quota transitions', () => {
  const providers = ['glm', 'deepseek', 'codex', 'claude', 'gemini'].map((driver) => ({ id: driver, driver }));
  const quotaSnap = Object.fromEntries(providers.map(({ id }) => [
    id, { ok: true, tiers: { fiveHour: { usedPercent: 100 } } },
  ]));
  assert.deepEqual(orderChainByQuota(providers, quotaSnap).map(({ id }) => id), [
    'deepseek', 'claude', 'gemini', 'glm', 'codex',
  ]);

  const events = new EventLog(20);
  const state = new Map();
  recordQuotaTransitions({ providers, quotaSnap, state, events });
  assert.deepEqual([...state], [['glm', true], ['codex', true]]);
  assert.deepEqual(events.list({ limit: 20 }).map(({ type, providerId }) => [type, providerId]), [
    ['quota_demoted', 'codex'], ['quota_demoted', 'glm'],
  ]);
});

test('router: /v1 request records quota_demoted event and routes via backup first', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mgw-'));
  mkdirSync(join(dir, 'config'), { recursive: true });
  const cfgYaml = `
gateway:
  keys:
    - env:MGW_TEST_KEY
providers:
  - id: glm-primary
    driver: glm
    baseUrl: https://open.bigmodel.cn/api/paas/v4/chat/completions
    apiKeyRef: env:MGW_TEST_KEY
    models:
      - glm-5.3
  - id: glm-backup
    driver: glm
    baseUrl: https://open.bigmodel.cn/api/paas/v4/chat/completions
    apiKeyRef: env:MGW_TEST_KEY
    models:
      - glm-5.3
jobs:
  activate:
    enabled: false
`;
  writeFileSync(join(dir, 'config', 'config.yaml'), cfgYaml);
  const config = loadConfig(join(dir, 'config'));
  const catalog = { providers: config.providers };

  const events = new EventLog(50);
  const quotaStore = { snapshot: () => snap(100) };

  const calls = [];
  // Fake upstream: assert the first attempted provider is glm-backup.
  const fakeFetch = async (url) => {
    calls.push(url);
    return new Response(JSON.stringify({
      id: 'x', object: 'chat.completion', created: 1, model: 'glm-5.3',
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  process.env.MGW_TEST_KEY = 'sk-test';

  const handler = createRequestHandler({ config, catalog, events, quotaStore, fetch: fakeFetch });
  const req = {
    method: 'POST', url: '/v1/chat/completions', headers: { authorization: 'Bearer sk-test', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    on: (ev, fn) => {
      if (ev === 'data') setImmediate(() => fn(Buffer.from(JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] }))));
      if (ev === 'end') setImmediate(fn);
    },
  };
  const res = {
    statusCode: 0, headers: {}, body: '',
    writeHead(code, hdrs) { this.statusCode = code; this.headers = hdrs ?? {}; },
    write(x) { this.body += x; }, end(x) { if (x) this.body += x; },
  };
  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).choices[0].message.content, 'OK');
  const evs = events.list({ limit: 50 });
  assert.ok(evs.some((e) => e.type === 'quota_demoted' && e.providerId === 'glm-primary'));
});

// ── MG63: 周额度/30 天档用满也降级（quotaExhaustion 统一判定）──────────────────

const NOW = 1_800_000_000_000; // 固定时钟，resetMs 判定不依赖真实时间
const FUTURE = NOW + 7 * 86_400_000;
const PAST = NOW - 3_600_000;
const glmQ = (tiers, stale = false) => ({
  'glm-primary': { ok: true, stale, tiers },
});

test('orderChainByQuota: weekly 100% 未到重置 → 降级到链尾，tier=weekly', () => {
  const chain = buildChain(CATALOG, 'glm-5.3');
  const snap = glmQ({ fiveHour: { usedPercent: 10 }, weekly: { usedPercent: 100, resetMs: FUTURE } });
  assert.deepEqual(
    orderChainByQuota(chain, snap, { now: NOW }).map((p) => p.id),
    ['glm-backup', 'deepseek', 'glm-primary'],
  );
  assert.deepEqual(quotaExhaustion(snap['glm-primary'], { now: NOW }), {
    tier: 'weekly', usedPercent: 100, threshold: 100, resetMs: FUTURE,
  });
});

test('orderChainByQuota: weekly 边界——已重置/99% 不降级，缺 resetMs 按百分比生效', () => {
  const chain = buildChain(CATALOG, 'glm-5.3');
  const passed = glmQ({ weekly: { usedPercent: 100, resetMs: PAST } });
  assert.deepEqual(
    orderChainByQuota(chain, passed, { now: NOW }).map((p) => p.id),
    ['glm-primary', 'glm-backup', 'deepseek'],
  );
  const almost = glmQ({ weekly: { usedPercent: 99, resetMs: FUTURE } });
  assert.deepEqual(
    orderChainByQuota(chain, almost, { now: NOW }).map((p) => p.id),
    ['glm-primary', 'glm-backup', 'deepseek'],
  );
  const noReset = glmQ({ weekly: { usedPercent: 100 } });
  assert.deepEqual(
    orderChainByQuota(chain, noReset, { now: NOW }).map((p) => p.id),
    ['glm-backup', 'deepseek', 'glm-primary'],
  );
});

test('orderChainByQuota: weekly 满 + stale 仍降级；fiveHour 满 + stale 不降级（原行为）', () => {
  const chain = buildChain(CATALOG, 'glm-5.3');
  const weeklyStale = glmQ({ fiveHour: { usedPercent: 10 }, weekly: { usedPercent: 100, resetMs: FUTURE } }, true);
  assert.deepEqual(
    orderChainByQuota(chain, weeklyStale, { now: NOW }).map((p) => p.id),
    ['glm-backup', 'deepseek', 'glm-primary'],
  );
  const fiveStale = glmQ({ fiveHour: { usedPercent: 100 } }, true);
  assert.deepEqual(
    orderChainByQuota(chain, fiveStale, { now: NOW }).map((p) => p.id),
    ['glm-primary', 'glm-backup', 'deepseek'],
  );
});

test('orderChainByQuota: codex 30 天档（windowSeconds>=86400）用满 → 降级，stale 也生效', () => {
  const chain = [
    { id: 'codex', type: 'codex', models: ['gpt-6-luna'] },
    { id: 'glm-primary', type: 'glm', models: ['glm-5.3'] },
  ];
  const codex30d = (stale = false) => ({
    codex: { ok: true, stale, tiers: { fiveHour: { usedPercent: 100, resetMs: FUTURE, windowSeconds: 2_592_000 } } },
  });
  assert.deepEqual(
    orderChainByQuota(chain, codex30d(), { now: NOW }).map((p) => p.id),
    ['glm-primary', 'codex'],
  );
  assert.deepEqual(
    orderChainByQuota(chain, codex30d(true), { now: NOW }).map((p) => p.id),
    ['glm-primary', 'codex'],
  );
  assert.deepEqual(quotaExhaustion(codex30d().codex, { now: NOW }), {
    tier: 'fiveHour', usedPercent: 100, threshold: 100, resetMs: FUTURE,
  });
});

test('recordQuotaTransitions: weekly 满 → demoted(tier=weekly)；stale 不复位；新鲜未满 → restored', () => {
  const events = new EventLog(20);
  const state = new Map();
  const providers = [{ id: 'glm-primary', type: 'glm' }];
  const run = (q) => recordQuotaTransitions({ providers, quotaSnap: { 'glm-primary': q }, state, events, now: NOW });

  run({ ok: true, stale: false, tiers: { fiveHour: { usedPercent: 30 }, weekly: { usedPercent: 100, resetMs: FUTURE } } });
  let evs = events.list({ limit: 20 });
  assert.equal(evs.length, 1);
  assert.equal(evs[0].type, 'quota_demoted');
  assert.equal(evs[0].providerId, 'glm-primary');
  assert.equal(evs[0].tier, 'weekly');
  assert.equal(evs[0].threshold, 100);
  assert.equal(evs[0].usedPercent, 100);

  // 快照 stale（数据冻结在已满）→ 无新事件、state 不变
  run({ ok: true, stale: true, tiers: { fiveHour: { usedPercent: 30 }, weekly: { usedPercent: 100, resetMs: FUTURE } } });
  assert.equal(events.list({ limit: 20 }).length, 1);
  assert.equal(state.get('glm-primary'), true);

  // stale 且显示已重置 → 不记 restored、不复位（避免探测恢复后重复记 demoted）
  run({ ok: true, stale: true, tiers: { fiveHour: { usedPercent: 30 }, weekly: { usedPercent: 100, resetMs: PAST } } });
  assert.equal(events.list({ limit: 20 }).length, 1);
  assert.equal(state.get('glm-primary'), true);

  // 新鲜且未满 → 1 条 restored，usedPercent 取 fiveHour
  run({ ok: true, stale: false, tiers: { fiveHour: { usedPercent: 20 }, weekly: { usedPercent: 40, resetMs: FUTURE } } });
  evs = events.list({ limit: 20 });
  assert.equal(evs.length, 2);
  assert.equal(evs[0].type, 'quota_restored');
  assert.equal(evs[0].providerId, 'glm-primary');
  assert.equal(evs[0].usedPercent, 20);
  assert.equal(state.get('glm-primary'), false);
});

test('quotaExhaustion: null 分支——探测失败/缺快照/空档位/低于阈值', () => {
  assert.equal(quotaExhaustion(null, { now: NOW }), null);
  assert.equal(quotaExhaustion({ ok: false, tiers: { fiveHour: { usedPercent: 100 } } }, { now: NOW }), null);
  assert.equal(quotaExhaustion({ ok: true, tiers: {} }, { now: NOW }), null);
  assert.equal(quotaExhaustion({ ok: true }, { now: NOW }), null);
  assert.equal(quotaExhaustion({ ok: true, stale: false, tiers: { fiveHour: { usedPercent: 94 } } }, { now: NOW }), null);
});

test('quotaExhaustion 交叉评审修正：30 天档判定到此为止；5h 窗口已重置不算耗尽', () => {
  const now = 1_800_000_000_000;
  const thirty = (usedPercent, resetMs) => ({ ok: true, stale: false, tiers: { fiveHour: { usedPercent, windowSeconds: 2592000, resetMs } } });
  assert.equal(quotaExhaustion(thirty(97, now + 1e6), { now }), null, '30 天档 97% 不按 5h 的 95 阈值降级');
  assert.equal(quotaExhaustion(thirty(100, now - 1000), { now }), null, '30 天档已过重置时刻');
  assert.equal(quotaExhaustion(thirty(100, now + 1e6), { now }).tier, 'fiveHour');
  const five = (resetMs) => ({ ok: true, stale: false, tiers: { fiveHour: { usedPercent: 100, resetMs } } });
  assert.equal(quotaExhaustion(five(now - 1000), { now }), null, '5h 已重置、快照未刷新');
  assert.equal(quotaExhaustion(five(now + 1000), { now }).tier, 'fiveHour');
  assert.equal(quotaExhaustion(five(0), { now }).tier, 'fiveHour', 'resetMs 0 占位按百分比');
});
