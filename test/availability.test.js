// availability.test.js — /v1/availability 纯函数判定 + HTTP 路由装配（MG65）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAvailability } from '../src/ops/availability.js';
import { createRequestHandler } from '../src/gateway/router.js';
import { EventLog } from '../src/events.js';
import { loadConfig } from '../src/config.js';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const NOW = 1_800_000_000_000; // 固定时钟：resetMs/resetsAt 判定不依赖真实时间
const H = 3_600_000;
const D = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();

const GLM_PRIMARY = { id: 'glm-primary', driver: 'glm', models: ['glm-5.3'] };
const GLM_BACKUP = { id: 'glm-backup', driver: 'glm', models: ['glm-5.3'] };
const DEEPSEEK = { id: 'deepseek', driver: 'deepseek', type: 'openai', models: ['glm-5.3'] };
const CATALOG = { providers: [GLM_PRIMARY, GLM_BACKUP, DEEPSEEK] };
const TWO_GLM = { providers: [GLM_PRIMARY, GLM_BACKUP] };
const ONE_GLM = { providers: [GLM_PRIMARY] };

// fixtures / helpers
const tier = (usedPercent, resetMs) => ({ usedPercent, ...(resetMs != null ? { resetMs } : {}) });
const quotaQ = (id, tiers, extra = {}) => ({
  [id]: { ok: true, stale: false, fetchedAt: iso(NOW - 60_000), tiers, ...extra },
});
const findP = (body, id) => body.providers.find((p) => p.id === id);

// ── 纯函数判定 ─────────────────────────────────────────────────────────

test('model 预检：glm 5h 用满（resetMs 未来）+ backup 有余量 → 整体 available，primary exhausted', () => {
  const quotaSnap = {
    ...quotaQ('glm-primary', { fiveHour: tier(100, NOW + 2 * H) }),
    ...quotaQ('glm-backup', { fiveHour: tier(10) }),
  };
  const body = buildAvailability({
    catalog: CATALOG, target: { model: 'glm-5.3' },
    quotaSnap, probeIds: ['glm-primary', 'glm-backup'], now: NOW,
  });
  assert.equal(body.status, 'available');
  assert.equal(body.checkedAt, iso(NOW));
  assert.equal(body.earliestResetAt, null); // 整体可用 → 不给恢复时间
  const primary = findP(body, 'glm-primary');
  assert.equal(primary.status, 'exhausted');
  assert.equal(primary.reason, 'quota_fiveHour');
  assert.equal(primary.resetAt, iso(NOW + 2 * H));
  assert.equal(primary.fetchedAt, iso(NOW - 60_000));
  assert.equal(primary.stale, false);
  const backup = findP(body, 'glm-backup');
  assert.equal(backup.status, 'available');
  assert.equal(backup.reason, 'ok');
  assert.equal(backup.resetAt, null);
});

test('两个渠道都用满 → 整体 exhausted，earliestResetAt 取较早者', () => {
  const quotaSnap = {
    ...quotaQ('glm-primary', { fiveHour: tier(100, NOW + 2 * H) }),
    ...quotaQ('glm-backup', { fiveHour: tier(100, NOW + 1 * H) }),
  };
  const body = buildAvailability({ catalog: TWO_GLM, target: { model: 'glm-5.3' }, quotaSnap, now: NOW });
  assert.equal(body.status, 'exhausted');
  assert.equal(body.earliestResetAt, iso(NOW + 1 * H)); // 跨渠道任一恢复即可用
});

test('单渠道 5h 与 weekly 同时用满 → reason 合并、resetAt 取较晚者', () => {
  const quotaSnap = quotaQ('glm-primary', {
    fiveHour: tier(100, NOW + 2 * H),
    weekly: tier(100, NOW + 3 * D),
  });
  const body = buildAvailability({ catalog: ONE_GLM, target: { model: 'glm-5.3' }, quotaSnap, now: NOW });
  assert.equal(body.status, 'exhausted');
  const p = findP(body, 'glm-primary');
  assert.equal(p.reason, 'quota_fiveHour+weekly');
  assert.equal(p.resetAt, iso(NOW + 3 * D)); // 全部命中的窗口都恢复才算恢复
  assert.equal(body.earliestResetAt, iso(NOW + 3 * D));
});

test('weekly 用满且 stale → 仍 exhausted；5h 用满且 stale → unknown/stale', () => {
  const weeklyStale = buildAvailability({
    catalog: ONE_GLM, target: { model: 'glm-5.3' },
    quotaSnap: quotaQ('glm-primary', { fiveHour: tier(10), weekly: tier(100, NOW + 3 * D) }, { stale: true }),
    now: NOW,
  });
  assert.equal(weeklyStale.status, 'exhausted');
  const wp = findP(weeklyStale, 'glm-primary');
  assert.equal(wp.reason, 'quota_weekly');
  assert.equal(wp.resetAt, iso(NOW + 3 * D));
  assert.equal(wp.stale, true);

  const fiveStale = buildAvailability({
    catalog: ONE_GLM, target: { model: 'glm-5.3' },
    quotaSnap: quotaQ('glm-primary', { fiveHour: tier(100, NOW + 2 * H) }, { stale: true }),
    now: NOW,
  });
  assert.equal(fiveStale.status, 'unknown');
  const fp = findP(fiveStale, 'glm-primary');
  assert.equal(fp.reason, 'stale');
  assert.equal(fp.resetAt, null);
});

test('余额型：isAvailable=false / balance.total<=0 → exhausted/balance，resetAt null', () => {
  const cat = { providers: [{ ...DEEPSEEK, models: ['deepseek-chat'] }] };
  const a = buildAvailability({
    catalog: cat, target: { model: 'deepseek-chat' },
    quotaSnap: { deepseek: { ok: true, stale: false, fetchedAt: iso(NOW - 60_000), isAvailable: false, balance: { total: '1.20' }, tiers: null } },
    now: NOW,
  });
  assert.equal(a.status, 'exhausted');
  const ap = findP(a, 'deepseek');
  assert.equal(ap.status, 'exhausted');
  assert.equal(ap.reason, 'balance');
  assert.equal(ap.resetAt, null);
  assert.equal(ap.driver, 'deepseek');
  assert.equal(ap.type, 'deepseek');

  const b = buildAvailability({
    catalog: cat, target: { model: 'deepseek-chat' },
    quotaSnap: { deepseek: { ok: true, stale: false, fetchedAt: iso(NOW - 60_000), isAvailable: null, balance: { total: '-1.2' }, tiers: null } },
    now: NOW,
  });
  assert.equal(findP(b, 'deepseek').reason, 'balance');
  assert.equal(b.status, 'exhausted');
});

test('无快照：按量渠道不在探针名单 → available/no_probe；在名单但快照未到 → unknown/no_snapshot；探测失败 → unknown/probe_failed', () => {
  const cat = { providers: [
    { id: 'metered', driver: 'openai', models: ['m-1'] },
    { id: 'glm-x', driver: 'glm', models: ['m-1'] },
    { id: 'glm-y', driver: 'glm', models: ['m-1'] },
  ] };
  const body = buildAvailability({
    catalog: cat, target: { model: 'm-1' },
    quotaSnap: { 'glm-y': { ok: false, tiers: null } },
    probeIds: ['glm-x', 'glm-y'], now: NOW,
  });
  const metered = findP(body, 'metered');
  assert.equal(metered.status, 'available');
  assert.equal(metered.reason, 'no_probe');
  assert.equal(metered.fetchedAt, null);
  assert.equal(metered.stale, null);
  const gx = findP(body, 'glm-x');
  assert.equal(gx.status, 'unknown');
  assert.equal(gx.reason, 'no_snapshot');
  const gy = findP(body, 'glm-y');
  assert.equal(gy.status, 'unknown');
  assert.equal(gy.reason, 'probe_failed');
  assert.equal(body.status, 'available'); // metered 可用 → 整体可用
});

test('凭据/熔断：registry healthy:false → unavailable/credentials；熔断 open → unavailable，resetAt=cooldownEndsAt 且参与 earliestResetAt', () => {
  const CD = iso(NOW + 30 * 60_000);
  const body = buildAvailability({
    catalog: TWO_GLM, target: { model: 'glm-5.3' },
    registrySnap: { 'glm-primary': { healthy: false, reason: 'secrets_missing' } },
    circuitSnap: { 'glm-backup': { phase: 'open', cooldownEndsAt: CD, failures: 3 } },
    now: NOW,
  });
  const primary = findP(body, 'glm-primary');
  assert.equal(primary.status, 'unavailable');
  assert.equal(primary.reason, 'credentials');
  assert.equal(primary.resetAt, null);
  const backup = findP(body, 'glm-backup');
  assert.equal(backup.status, 'unavailable');
  assert.equal(backup.reason, 'circuit_open');
  assert.equal(backup.resetAt, CD);
  assert.equal(body.status, 'unknown'); // 无 available、无 exhausted
  assert.equal(body.earliestResetAt, CD); // 熔断冷却时间参与整体最早恢复
});

test('provider 预检：observed 快照（tier 只有 resetsAt、带 account）→ weekly 满时 exhausted，5h disabled 被跳过', () => {
  const cat = { providers: [{ id: 'gemini', driver: 'gemini', monitor: true, models: [] }] };
  const WEEKLY_RESET = iso(NOW + 2 * D);
  const body = buildAvailability({
    catalog: cat, target: { provider: 'gemini' },
    observedSnap: { gemini: {
      ok: true, stale: false, fetchedAt: iso(NOW - 5 * 60_000),
      tiers: {
        fiveHour: { usedPercent: 100, resetsAt: iso(NOW + H), disabled: true }, // disabled → 跳过
        weekly: { usedPercent: 100, resetsAt: WEEKLY_RESET },
      },
      account: 'u***@gmail.com',
    } },
    now: NOW,
  });
  assert.equal(body.status, 'exhausted');
  const g = findP(body, 'gemini');
  assert.equal(g.reason, 'quota_weekly');
  assert.equal(g.resetAt, WEEKLY_RESET); // resetsAt（ISO）归一成 resetMs 再回填
  assert.equal(g.account, 'u***@gmail.com'); // 脱敏 account 原样带出
  assert.equal(body.earliestResetAt, WEEKLY_RESET);
});

test('未知模型/渠道 → null', () => {
  assert.equal(buildAvailability({ catalog: CATALOG, target: { model: 'no-such-model' }, now: NOW }), null);
  assert.equal(buildAvailability({ catalog: CATALOG, target: { provider: 'no-such-provider' }, now: NOW }), null);
  assert.equal(buildAvailability({ catalog: CATALOG, target: {}, now: NOW }), null);
});

// ── HTTP 装配（createRequestHandler，写法参考 test/quota-routing.test.js）──────

function fakeRes() {
  return {
    statusCode: 0, headers: {}, body: '',
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
    writeHead(code, hdrs) { this.statusCode = code; Object.assign(this.headers, hdrs ?? {}); },
    write(x) { this.body += x; },
    end(x) { if (x) this.body += x; },
  };
}

test('HTTP /v1/availability：无 key → 401；model+provider 并给 → 400；正常 → 200 + no-store', async () => {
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
  - id: bailian
    driver: dashscope
    apiKeyRef: env:MGW_TEST_KEY
    workspaceIdRef: env:MGW_TEST_KEY
    models:
      - text-embedding-v4
jobs:
  activate:
    enabled: false
`;
  writeFileSync(join(dir, 'config', 'config.yaml'), cfgYaml);
  const config = loadConfig(join(dir, 'config'));
  process.env.MGW_TEST_KEY = 'sk-test';
  const handler = createRequestHandler({
    config, catalog: { providers: config.providers }, events: new EventLog(50),
    quotaStore: { snapshot: () => ({ bailian: { ok: true, isAvailable: false, balance: { total: '0' } } }) },
  });
  const call = async (url, headers = {}) => {
    const res = fakeRes();
    await handler({ method: 'GET', url, headers, socket: { remoteAddress: '127.0.0.1' } }, res);
    return res;
  };

  const noKey = await call('/v1/availability?model=glm-5.3');
  assert.equal(noKey.statusCode, 401);
  assert.equal(JSON.parse(noKey.body).error, 'unauthorized');

  const both = await call('/v1/availability?model=glm-5.3&provider=glm-primary', { authorization: 'Bearer sk-test' });
  assert.equal(both.statusCode, 400);
  assert.equal(JSON.parse(both.body).error, 'exactly one of model or provider is required');

  const ok = await call('/v1/availability?model=glm-5.3', { authorization: 'Bearer sk-test' });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['cache-control'], 'no-store');
  const body = JSON.parse(ok.body);
  assert.deepEqual(body.target, { model: 'glm-5.3' });
  assert.equal(body.status, 'available'); // 无快照按量口径：no_probe → 可用
  assert.equal(body.providers.length, 1);
  assert.equal(body.providers[0].id, 'glm-primary');
  assert.equal(body.providers[0].driver, 'glm');

  const embeddings = await call('/v1/availability?provider=bailian', { authorization: 'Bearer sk-test' });
  assert.equal(embeddings.statusCode, 200);
  const { providers: [bailian] } = JSON.parse(embeddings.body);
  assert.deepEqual([bailian.id, bailian.driver, bailian.reason], ['bailian', 'dashscope', 'balance']);

  const notFound = await call('/v1/availability?model=nope', { authorization: 'Bearer sk-test' });
  assert.equal(notFound.statusCode, 404);
  assert.equal(JSON.parse(notFound.body).error, 'unknown model or provider');
});

test('交叉评审修正：监控位无快照 unknown；provider 自身 healthy:false；非法重置时间；模型查询以可路由渠道为准', () => {
  const gemini = { id: 'gemini', driver: 'gemini', monitor: true, models: [] };
  const r1 = buildAvailability({ catalog: { providers: [gemini] }, target: { provider: 'gemini' }, now: NOW });
  assert.deepEqual([r1.status, r1.providers[0].reason], ['unknown', 'no_snapshot']);

  const dash = { id: 'dashscope', driver: 'dashscope', routable: true, healthy: false, models: ['text-embedding-v4'] };
  const r2 = buildAvailability({ catalog: { providers: [dash] }, target: { provider: 'dashscope' }, now: NOW });
  assert.deepEqual([r2.status, r2.providers[0].reason], ['unknown', 'credentials']);
  assert.equal(r2.providers[0].status, 'unavailable');

  const glm = GLM_PRIMARY;
  const bad = { 'glm-primary': { ok: true, stale: false, tiers: { weekly: { usedPercent: 100, resetsAt: 'not-a-date' } } } };
  const r3 = buildAvailability({ catalog: { providers: [glm] }, target: { model: 'glm-5.3' }, quotaSnap: bad, now: NOW });
  assert.deepEqual([r3.status, r3.providers[0].resetAt], ['exhausted', null]);

  const claudeMon = { id: 'claude', driver: 'claude', monitor: true, models: ['glm-5.3'] };
  const full = { 'glm-primary': { ok: true, stale: false, tiers: { fiveHour: { usedPercent: 100, resetMs: NOW + 1000 } } } };
  const r4 = buildAvailability({ catalog: { providers: [glm, claudeMon] }, target: { model: 'glm-5.3' }, quotaSnap: full, now: NOW });
  assert.deepEqual(r4.providers.map((p) => p.id), ['glm-primary'], '可路由链存在时不混入监控位');
  assert.equal(r4.status, 'exhausted');
});
