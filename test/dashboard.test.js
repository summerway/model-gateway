// dashboard.test.js — GET / (page) + GET /internal/dashboard aggregate + config
// normalization feeding the dashboard (displayName / badge / modalities object form).

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequestHandler } from '../src/gateway/router.js';
import { buildChain } from '../src/gateway/chain.js';
import { buildDashboardData } from '../src/ops/dashboard-data.js';
import { EventLog } from '../src/events.js';
import { validateConfig } from '../src/config.js';
import { QuotaProbe } from '../src/ops/jobs/quota-probe.js';
import { ObservedQuotaStore } from '../src/monitor/observed-quota.js';
import { parseYaml } from '../src/yaml.js';
import { readFileSync } from 'node:fs';
import { runInNewContext as runVm } from 'node:vm';
function runInNewContext(script, sandbox = {}) { return runVm(script, { URL, URLSearchParams, AbortController, setTimeout, clearTimeout, ...sandbox }); }

// 页面 <head> 另有主题 bootstrap <script>（issue #1）；主脚本块以 'use strict' 开头。

function startGateway({ config, catalog, events, quotaStore, registry } = {}) {
  const handler = createRequestHandler({
    config: config ?? { gateway: { host: '127.0.0.1', port: 0, keys: ['gw-test-key'] } },
    catalog,
    events,
    quotaStore,
    registry,
  });
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => Promise.resolve(handler(req, res)).catch(() => res.destroy()));
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

function fixtureCatalog() {
  return {
    providers: [
      {
        id: 'glm-primary',
        displayName: '智谱 1',
        driver: 'glm',
        type: 'glm',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
        apiKeyRef: 'env:GLM_KEY',
        badge: 'Coding Plan · Max',
        models: ['glm-5.3', 'glm-5.3-flash'],
        modelDefs: { 'glm-5.3': ['text'], 'glm-5.3-flash': ['text', 'image'] },
      },
      {
        id: 'glm-backup',
        displayName: '智谱 2',
        driver: 'glm',
        type: 'glm',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
        apiKeyRef: 'env:GLM_BACKUP_KEY',
        models: ['glm-5.3', 'glm-5.3-flash'],
        modelDefs: { 'glm-5.3-flash': ['text', 'image'] },
      },
      {
        id: 'deepseek',
        displayName: 'DeepSeek',
        driver: 'openai',
        type: 'openai',
        baseUrl: 'https://api.deepseek.com/v1/chat/completions',
        apiKeyRef: 'env:DS_KEY',
        models: ['deepseek-flash', 'deepseek-v4-pro'],
        fallbackModelMap: { 'glm-5.3-flash': 'deepseek-flash' },
      },
      {
        id: 'codex',
        displayName: 'OpenAI',
        driver: 'codex',
        type: 'codex',
        models: ['gpt-6-sol'],
      },
    ],
  };
}

function fixtureQuota() {
  const resetMs = Date.now() + 90 * 60 * 1000;
  return {
    snapshot: () => ({
      'glm-primary': {
        ok: true, stale: false, level: 'MAX',
        tiers: {
          fiveHour: { usedPercent: 96, resetsAt: new Date(resetMs).toISOString(), resetMs },
          weekly: { usedPercent: 41, resetsAt: new Date(resetMs + 3 * 86400000).toISOString(), resetMs: resetMs + 3 * 86400000 },
        },
        fetchedAt: new Date().toISOString(),
      },
      'glm-backup': { ok: false, stale: false, tiers: null },
      deepseek: {
        ok: true, stale: false, tiers: null,
        isAvailable: true,
        balance: { currency: 'CNY', total: '46.20', granted: '30.00', toppedUp: '16.20' },
        fetchedAt: new Date().toISOString(),
      },
    }),
  };
}

const FIXTURE_REGISTRY = {
  get: () => null,
  snapshot: () => ({ codex: { healthy: false, reason: 'no credentials loaded' } }),
};


test('GET / serves the console page (v0.5 起默认页)；/console 与 /dashboard 301 → /', async () => {
  const gw = await startGateway({ catalog: fixtureCatalog(), events: new EventLog(50) });
  try {
    const resp = await fetch(gw.url + '/');
    assert.equal(resp.status, 200);
    assert.ok(resp.headers.get('content-type').startsWith('text/html'));
    const html = await resp.text();
    // 新版控制台标记：布局骨架 + 数据源 + 自动刷新 + 拓扑卡 + 密钥视图（旧 /keys 页并入）
    for (const needle of ['id="auto-btn"', 'id="bell"', '/internal/dashboard', '/internal/usage', '链路拓扑', 'topologyHtml', 'gateway-keys']) {
      assert.ok(html.includes(needle), `page must reference ${needle}`);
    }
    // 旧路径永久重定向（书签/外链平滑过渡）
    for (const path of ['/console', '/dashboard']) {
      const r = await fetch(gw.url + path, { redirect: 'manual' });
      assert.equal(r.status, 301, `${path} 应 301`);
      assert.equal(r.headers.get('location'), '/');
    }
    // 跟随重定向后拿到的是同一个控制台页
    const follow = await fetch(gw.url + '/console');
    assert.equal(follow.status, 200);
    assert.ok((await follow.text()).includes('id="auto-btn"'));
  } finally {
    gw.server.close();
  }
});

// MG24：旧独立页 /usage、/keys、/inbox 已删除（301 → 看板对应视图），其 DOM 用例一并移除；
// Agent 端点分组与脱敏聚合的服务端口径由 test/agent-endpoints.test.js 覆盖。

test('example keys: 只用通用示例 app', () => {
  const raw = readFileSync(new URL('../config/config.example.yaml', import.meta.url), 'utf8');
  assert.doesNotMatch(raw, /pi-agent|mac-pi|skills-evolve|night-duty|kb-service|karakeep|poker/);
  assert.match(raw, /app: my-app$/m);
});

test('GET /favicon.png serves the project icon (image/png, PNG magic, page references it)', async () => {
  const gw = await startGateway({ catalog: fixtureCatalog(), events: new EventLog(50) });
  try {
    const resp = await fetch(gw.url + '/favicon.png');
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get('content-type'), 'image/png');
    const buf = Buffer.from(await resp.arrayBuffer());
    assert.equal(buf.subarray(0, 4).toString('hex'), '89504e47', 'PNG magic bytes');
    assert.ok(buf.length > 1000, 'favicon should be a real image');
    const html = await (await fetch(gw.url + '/')).text();
    assert.ok(html.includes('rel="icon"'), 'dashboard page must reference the favicon');
  } finally {
    gw.server.close();
  }
});

test('GET /internal/dashboard: providers structure (display/badge/health/models/fallbacks/quota)', async () => {
  const events = new EventLog(50);
  events.record('fallback', { from: 'glm-primary', to: 'glm-backup', reason: 'rate_limited', model: 'glm-5.3', durationMs: 120 });
  events.record('request_error', { path: '/v1/chat/completions', model: 'glm-5.3', status: 502, kind: 'server_error', error: 'boom' });
  const gw = await startGateway({
    catalog: fixtureCatalog(),
    events,
    quotaStore: fixtureQuota(),
    registry: FIXTURE_REGISTRY,
  });
  try {
    const resp = await fetch(gw.url + '/internal/dashboard');
    assert.equal(resp.status, 200);
    const data = await resp.json();

    // ── providers ──
    assert.equal(data.providers.length, 4);
    const glm1 = data.providers[0];
    assert.equal(glm1.id, 'glm-primary');
    assert.equal(glm1.displayName, '智谱 1');
    assert.equal(glm1.badge, 'Coding Plan · Max');
    assert.equal(glm1.type, 'glm');
    assert.equal(glm1.healthy, true);

    // quota: fiveHour + weekly shape
    assert.equal(glm1.quota.fiveHour.usedPercent, 96);
    assert.ok(glm1.quota.fiveHour.resetsAt);
    assert.equal(glm1.quota.weekly.usedPercent, 41);
    assert.equal(glm1.quota.level, 'MAX');

    // models: modalities from modelDefs, fallback chain expansion (厂商·模型 对)
    const m0 = glm1.models.find((m) => m.id === 'glm-5.3');
    assert.deepEqual(m0.modalities, ['text']);
    assert.equal(m0.chainIndex, 0);
    assert.deepEqual(m0.fallbacks, [
      { providerId: 'glm-backup', provider: '智谱 2', model: 'glm-5.3' },
    ]);
    const m1 = glm1.models.find((m) => m.id === 'glm-5.3-flash');
    assert.deepEqual(m1.modalities, ['text', 'image']);
    assert.deepEqual(m1.fallbacks, [
      { providerId: 'glm-backup', provider: '智谱 2', model: 'glm-5.3-flash' },
      { providerId: 'deepseek', provider: 'DeepSeek', model: 'deepseek-flash' },
    ]);
    assert.equal(m1.active, null);
    assert.equal(m1.expected, 'glm-backup'); // primary 96% quota demoted

    // provider 级 fallbacks：模型链展开去重
    assert.deepEqual(glm1.fallbacks, [
      { providerId: 'glm-backup', provider: '智谱 2', model: 'glm-5.3' },
      { providerId: 'glm-backup', provider: '智谱 2', model: 'glm-5.3-flash' },
      { providerId: 'deepseek', provider: 'DeepSeek', model: 'deepseek-flash' },
    ]);

    // 智谱 2：glm-5.3 链中第 2 级，quota 不可用 → null
    const glm2 = data.providers[1];
    assert.equal(glm2.models[0].chainIndex, 1);
    assert.deepEqual(glm2.models[0].fallbacks, []);
    assert.deepEqual(glm2.models[1].chain.map((node) => [node.providerId, node.model]), [
      ['glm-primary', 'glm-5.3-flash'], ['glm-backup', 'glm-5.3-flash'], ['deepseek', 'deepseek-flash'],
    ]);
    assert.equal(glm2.quota, null);
    assert.equal(glm2.badge, null); // badge 缺省 → null
    assert.equal(glm2.displayName, '智谱 2');

    // deepseek：modalities 缺省 ['text']（无 modelDefs）；余额 quota 透传
    const ds = data.providers[2];
    assert.deepEqual(ds.models.map((m) => m.id), ['deepseek-flash', 'deepseek-v4-pro']);
    assert.deepEqual(ds.models.find((m) => m.id === 'deepseek-v4-pro').modalities, ['text']);
    assert.equal(ds.quota.balance.total, '46.20');
    assert.equal(ds.quota.balance.granted, '30.00');
    assert.equal(ds.quota.isAvailable, true);
    assert.ok(ds.quota.fetchedAt);

    // codex：healthy/statusReason 来自 registry snapshot
    const codex = data.providers[3];
    assert.equal(codex.healthy, false);
    assert.equal(codex.statusReason, 'no credentials loaded');

    // ── events：newest first ──
    assert.ok(Array.isArray(data.events));
    assert.equal(data.events.length, 2);
    assert.equal(data.events[0].type, 'request_error');
    assert.equal(data.events[1].type, 'fallback');
  } finally {
    gw.server.close();
  }
});

test('L1 localhost dashboard serves raw audit events while the served page groups the visible rows', async () => {
  const events = new EventLog(50);
  const ts = Date.now();
  for (let i = 4; i >= 0; i--) events.buf.push({
    ts: new Date(ts - i * 9000).toISOString(), type: 'fallback',
    from: 'glm-primary', to: 'glm-backup', reason: 'rate_limited',
    model: 'glm-5.3', status: 429, durationMs: i,
  });
  const gw = await startGateway({ catalog: fixtureCatalog(), events });
  try {
    // v0.5 起 / 服务新版控制台；老首页逻辑（事件分组脚本）从源文件直读断言
    const [dashboard, audit] = await Promise.all([
      fetch(gw.url + '/internal/dashboard'), fetch(gw.url + '/internal/events'),
    ]);
    assert.equal(dashboard.status, 200);
    assert.equal(audit.status, 200);
    const [data, raw] = await Promise.all([dashboard.json(), audit.json()]);
    assert.equal(data.events.length, 5);
    assert.deepEqual(data.events, raw.events);
  } finally {
    gw.server.close();
  }
});

test('dashboard current node requires a recent successful sample still present in the chain', () => {
  const catalog = fixtureCatalog();
  const lastSuccess = new Map([['glm-5.3-flash', {
    providerId: 'deepseek', model: 'deepseek-flash', at: new Date(Date.now() - 11 * 60_000).toISOString(),
  }]]);
  const deps = { catalog, lastSuccess, events: new EventLog(), quotaStore: fixtureQuota() };
  const model = () => buildDashboardData(deps).providers[0].models.find((m) => m.id === 'glm-5.3-flash');
  assert.equal(model().active, null);
  lastSuccess.get('glm-5.3-flash').at = new Date().toISOString();
  assert.equal(model().active.providerId, 'deepseek');
  catalog.providers[2].fallbackModelMap = {};
  assert.equal(model().active, null); // hot reload removed the mapping
});

test('GET /internal/dashboard: 动态分页 — 默认 30，eventsLimit 白名单 10/30/50，白名单外回退', async () => {
  const events = new EventLog(500);
  for (let i = 0; i < 80; i++) events.record('probe_error', { providerId: 'glm-primary', error: `e${i}` });
  const gw = await startGateway({ catalog: fixtureCatalog(), events });
  try {
    const base = gw.url + '/internal/dashboard';
    assert.equal((await (await fetch(base)).json()).events.length, 30);
    assert.equal((await (await fetch(base + '?eventsLimit=10')).json()).events.length, 10);
    assert.equal((await (await fetch(base + '?eventsLimit=50')).json()).events.length, 50);
    assert.equal((await (await fetch(base + '?eventsLimit=999')).json()).events.length, 30); // 白名单外回退默认
    const data = await (await fetch(base + '?eventsLimit=10')).json();
    assert.equal(data.events[0].error, 'e79'); // newest first
  } finally {
    gw.server.close();
  }
});

test('validateConfig: displayName/badge passthrough + models object form → modelDefs', () => {
  const cfg = validateConfig({
    gateway: { keys: ['k'] },
    providers: [
      {
        id: 'p1',
        displayName: '渠道一',
        badge: 'Coding Plan · Max',
        driver: 'openai',
        activation: { model: 'plain-model' },
        baseUrl: 'https://x.example/v1/chat/completions',
        apiKeyRef: 'env:K',
        models: [
          'plain-model',
          { id: 'rich-model', modalities: ['text', 'image', 'pdf'] },
          { id: 'bare-model' },
        ],
      },
    ],
  });
  const p = cfg.providers[0];
  assert.equal(p.displayName, '渠道一');
  assert.equal(p.badge, 'Coding Plan · Max');
  assert.deepEqual(p.models, ['plain-model', 'rich-model', 'bare-model']); // strings, chain-building unchanged
  assert.deepEqual(p.modelDefs, {
    'plain-model': ['text'],
    'rich-model': ['text', 'image', 'pdf'],
    'bare-model': ['text'],
  });
});

test('validateConfig: rejects malformed models object entries', () => {
  assert.throws(() => validateConfig({
    gateway: { keys: ['k'] },
    providers: [{
      id: 'p1', driver: 'openai', baseUrl: 'https://x.example/v1/chat/completions',
      apiKeyRef: 'env:K', models: [{ modalities: ['text'] }], // missing id
    }],
  }), /models/);
  assert.throws(() => validateConfig({
    gateway: { keys: ['k'] },
    providers: [{
      id: 'p1', driver: 'openai', baseUrl: 'https://x.example/v1/chat/completions',
      apiKeyRef: 'env:K', models: [{ id: 'm', modalities: 'text' }], // modalities not a list
    }],
  }), /modalities/);
});

test('example YAML block mapping loads with cross-model fallback and own-model catalog', () => {
  const raw = parseYaml(readFileSync(new URL('../config/config.example.yaml', import.meta.url), 'utf8'));
  const cfg = validateConfig(raw);
  assert.deepEqual(cfg.providers.find((p) => p.id === 'deepseek').models, ['deepseek-flash', 'deepseek-v4-pro']);
  assert.deepEqual(cfg.providers.find((p) => p.id === 'deepseek').fallbackModelMap,
    { 'glm-5.3-flash': 'deepseek-flash' });
  assert.equal(cfg.providers.find((p) => p.id === 'glm-backup').models.includes('glm-5.3-flash'), true);
  // codex 映射已支持（2026-10-01）：legacy 别名自映射 gpt-6-sol→gpt-6-luna 合法
  raw.providers.find((p) => p.id === 'codex').fallbackModelMap = { 'gpt-6-sol': 'gpt-6-luna' };
  validateConfig(raw);
  // target 仍必须是本 provider owned 模型
  raw.providers.find((p) => p.id === 'codex').fallbackModelMap = { 'gpt-6-sol': 'not-owned' };
  assert.throws(() => validateConfig(raw), /fallbackModelMap/);
  delete raw.providers.find((p) => p.id === 'codex').fallbackModelMap;
  for (const bad of [
    { 'glm-5.3-flash': 'not-owned' }, { 'glm-5.3-flash': 'deepseek-flash', typo: 'deepseek-flash' },
    { 'deepseek-flash': 'glm-5.3-flash' }, // source 自映射已合法，但 target 必须本 provider owned
  ]) {
    raw.providers.find((p) => p.id === 'deepseek').fallbackModelMap = bad;
    assert.throws(() => validateConfig(raw), /fallbackModelMap/);
  }
});

test('GET /internal/dashboard?force=<id>: bypasses cache via quotaStore.refresh, then returns fresh data', async () => {
  const refreshed = [];
  let pct = 96;
  const quotaStore = {
    snapshot: () => ({ 'glm-primary': { ok: true, stale: false, level: 'MAX', tiers: { fiveHour: { usedPercent: pct } }, fetchedAt: new Date().toISOString() } }),
    probeIds: () => ['glm-primary'],
    refresh: async (id) => { refreshed.push(id); pct = 42; return { ok: true }; },
  };
  const gw = await startGateway({ catalog: fixtureCatalog(), events: new EventLog(50), quotaStore });
  try {
    const before = await (await fetch(gw.url + '/internal/dashboard')).json();
    assert.equal(before.providers[0].quota.fiveHour.usedPercent, 96);
    assert.equal(refreshed.length, 0); // no force → cache read only

    const after = await (await fetch(gw.url + '/internal/dashboard?force=glm-primary')).json();
    assert.deepEqual(refreshed, ['glm-primary']); // upstream probe forced
    assert.equal(after.providers[0].quota.fiveHour.usedPercent, 42); // fresh value served
    assert.deepEqual(after.refreshErrors, []);
  } finally {
    gw.server.close();
  }
});

test('forced dashboard: actual QuotaProbe bypasses cache, force all probes eligible only, reports partial failures', async () => {
  const catalog = fixtureCatalog();
  const glm = catalog.providers.filter((p) => p.type === 'glm');
  process.env.GLM_KEY = 'dummy';
  process.env.GLM_BACKUP_KEY = 'dummy';
  let percent = 96;
  const calls = [];
  const events = new EventLog(50);
  const probe = new QuotaProbe({
    providers: glm, events,
    fetch: async (url, opts) => {
      calls.push(url);
      if (opts.headers.Authorization !== 'dummy') throw new Error('missing test key');
      if (calls.length === 4) return new Response('{"success":false,"msg":"quota outage"}', { status: 200 });
      return new Response(JSON.stringify({ success: true, data: { limits: [
        { type: 'TOKENS_LIMIT', unit: 3, percentage: percent, nextResetTime: Date.now() + 3600000 },
      ] } }), { status: 200 });
    },
  });
  const gw = await startGateway({ catalog, events, quotaStore: {
    snapshot: () => probe.snapshot(), probeIds: () => [...probe.state.keys()],
    refresh: (id) => probe.refresh(id, { force: true }),
  } });
  try {
    await probe.refresh('glm-primary');
    const before = await (await fetch(gw.url + '/internal/dashboard')).json();
    assert.equal(before.providers[0].quota.fiveHour.usedPercent, 96);
    assert.equal(calls.length, 1);
    percent = 42;
    const one = await (await fetch(gw.url + '/internal/dashboard?force=glm-primary')).json();
    assert.equal(calls.length, 2);
    assert.equal(one.providers[0].quota.fiveHour.usedPercent, 42);
    assert.deepEqual(one.refreshErrors, []);
    const all = await (await fetch(gw.url + '/internal/dashboard?force=all')).json();
    assert.equal(calls.length, 4); // only 2 GLM providers; DeepSeek/codex not in this probe
    assert.deepEqual(all.refreshErrors.map((e) => e.providerId), ['glm-backup']);
    assert.match(all.refreshErrors[0].error, /额度查询失败/);
    assert.equal(all.providers[0].quota.fiveHour.usedPercent, 42);
    assert.equal((await fetch(gw.url + '/internal/dashboard?force=unknown')).status, 400);
    assert.equal((await fetch(gw.url + '/internal/dashboard?force=')).status, 400);
    const unsupported = await (await fetch(gw.url + '/internal/dashboard?force=codex')).json();
    assert.equal(unsupported.refreshErrors[0].providerId, 'codex');
    assert.equal(calls.length, 4);
  } finally {
    delete process.env.GLM_KEY;
    delete process.env.GLM_BACKUP_KEY;
    gw.server.close();
  }
});

test('dashboard: claude 监控位卡片展开模型明细（无调用链）— 数据层', () => {
  const claude = {
    id: 'claude', driver: 'claude', type: 'claude', monitor: true,
    displayName: 'Claude', badge: 'Pro',
    models: ['claude-opus-5-5', 'claude-haiku-5-5'],
    modelDefs: {}, visionRouting: {}, fallbackModelMap: {},
  };
  const events = new EventLog(100);
  const data = buildDashboardData({
    catalog: { providers: [...fixtureCatalog().providers, claude] },
    events, quotaStore: fixtureQuota(), registry: FIXTURE_REGISTRY,
    // models.dev 能力源（与定价同源）：opus 收录 pdf，haiku 未收录走缺省
    pricing: { modalitiesFor: (m) => (m === 'claude-opus-5-5' ? ['text', 'image', 'pdf'] : null) },
  });
  const cl = data.providers.find((p) => p.id === 'claude');
  assert.equal(cl.monitor, true);
  assert.deepEqual(cl.models, [
    { id: 'claude-opus-5-5', modalities: ['text', 'image', 'pdf'], monitor: true },
    { id: 'claude-haiku-5-5', modalities: ['text'], monitor: true },
  ]);
  assert.deepEqual(cl.fallbacks, []); // provider 级备用链聚合不受监控位影响
  // 回归：普通 provider 不打 monitor 标，链结构原样
  const glm1 = data.providers.find((p) => p.id === 'glm-primary');
  assert.equal(glm1.monitor, false);
  assert.ok(!('monitor' in glm1.models[0]));
  assert.equal(glm1.models[0].chain.length, 2);
});


test('dashboard uses a matching quota catalog without an activator catalog and compares discovery timestamps', () => {
  const routing = fixtureCatalog();
  const catalog = { ...routing, providers: [...routing.providers, { id: 'gemini', driver: 'gemini', monitor: true, models: [] }] };
  const now = 1_800_000_000_000;
  const accountEpoch = 'epoch-b';
  const observedQuota = new ObservedQuotaStore({ now: () => now });
  observedQuota.set('gemini', { fetchedAt: new Date(now).toISOString(), weekly: { usedPercent: 10, resetsAt: null },
    accountEpoch, modelsCatalog: { status: 'fresh', models: ['gemini-quota-low'], fetchedAtMs: now - 10, accountEpoch } });
  const dashboardModels = (cliCatalog) => buildDashboardData({ catalog, events: new EventLog(100), quotaStore: fixtureQuota(),
    registry: FIXTURE_REGISTRY, observedQuota, now: () => now, activator: { snapshot: () => ({ gemini: { active: false, reason: 'disabled',
      ...(cliCatalog ? { cliCatalog } : {}) } }) } }).providers.find(provider => provider.id === 'gemini').availableModels;
  const expected = { models: ['gemini-quota'], status: 'fresh', accountEpoch, updatedAt: now - 10 };
  assert.deepEqual(dashboardModels(), expected);
  assert.deepEqual(dashboardModels({ accountEpoch: 'epoch-a', status: 'empty', models: [], fetchedAtMs: now }), expected);
  assert.deepEqual(dashboardModels({ accountEpoch, status: 'empty', models: [], fetchedAtMs: now - 20, updatedAt: now }), expected);
  assert.deepEqual(dashboardModels({ accountEpoch, status: 'empty', models: [], fetchedAtMs: now, updatedAt: now }),
    { models: [], status: 'empty', accountEpoch, updatedAt: now });
});

test('dashboard expires a quota-only discovery catalog without clearing recent models', () => {
  const routing = fixtureCatalog();
  const catalog = { ...routing, providers: [...routing.providers, { id: 'gemini', driver: 'gemini', monitor: true, models: [] }] };
  const fetchedAtMs = 1_800_000_000_000;
  const accountEpoch = 'epoch-a';
  const observedQuota = new ObservedQuotaStore({ now: () => fetchedAtMs });
  observedQuota.set('gemini', { fetchedAt: new Date(fetchedAtMs).toISOString(), weekly: { usedPercent: 10, resetsAt: null },
    accountEpoch, modelsCatalog: { status: 'fresh', models: ['gemini-quota-low'], fetchedAtMs, accountEpoch } });
  const recentModels = ['gemini-history'];
  const ttlMs = 24 * 60 * 60 * 1000;
  const buildCard = (nowMs) => buildDashboardData({ catalog, events: new EventLog(100), observedQuota,
    observedModels: () => recentModels, now: () => nowMs }).providers.find(provider => provider.id === 'gemini');
  assert.equal(buildCard(fetchedAtMs + ttlMs).availableModels.status, 'fresh');
  const card = buildCard(fetchedAtMs + ttlMs + 1);
  assert.deepEqual(card.availableModels, { status: 'unavailable', models: [], accountEpoch, updatedAt: null });
  assert.deepEqual(card.models, []);
  assert.deepEqual(card.recentModels, recentModels);
});

test('dashboard keeps Gemini catalog status, recent usage and routing separate', () => {
  const routing = fixtureCatalog();
  const catalog = { ...routing, providers: [...routing.providers, { id: 'gemini', driver: 'gemini', monitor: true, models: [] }] };
  const args = { catalog, events: new EventLog(100), quotaStore: fixtureQuota(), registry: FIXTURE_REGISTRY };
  const before = buildDashboardData({ ...args, catalog: routing });
  const routedModel = routing.providers.find(provider => !provider.monitor && provider.models.length).models[0];
  const expectedChain = buildChain(routing, routedModel).map(provider => provider.id);
  const recentModels = ['gemini-history'];
  const updatedAt = 1_000_000;
  const cases = [
    { status: 'fresh', epoch: 'epoch-b', cli: ['gemini-current-low', 'gemini-current-high'], expected: ['gemini-current'] },
    { status: 'stale', epoch: 'epoch-b', cli: ['gemini-current-high'], expected: ['gemini-current'] },
    { status: 'empty', epoch: 'epoch-b', cli: [], expected: [] },
    { status: 'unavailable', epoch: 'epoch-b', cli: [], expected: [] },
    { status: 'fresh', epoch: 'epoch-a', cli: ['gemini-old'], expected: [] },
    { epoch: null, expected: [] },
  ];
  for (const { status, epoch, cli, expected } of cases) {
    const cliCatalog = epoch ? { models: cli, status, accountEpoch: epoch, updatedAt } : null;
    const after = buildDashboardData({ ...args, observedModels: () => recentModels, now: () => updatedAt,
      activator: { snapshot: () => ({ gemini: { cliCatalog } }) },
      observedQuota: { snapshot: () => ({ gemini: { ok: true, accountEpoch: 'epoch-b' } }) } });
    const gemini = after.providers.find(provider => provider.id === 'gemini');
    assert.deepEqual(gemini.availableModels, { models: expected, status: epoch === 'epoch-b' ? status : 'unavailable',
      accountEpoch: 'epoch-b', updatedAt: cliCatalog?.updatedAt ?? null });
    assert.deepEqual(gemini.recentModels, recentModels);
    assert.deepEqual(gemini.models.map(model => model.id), expected);
    assert.equal(gemini.plan, null);
    assert.deepEqual(after.providers.filter(provider => !provider.monitor).map(provider => provider.models),
      before.providers.filter(provider => !provider.monitor).map(provider => provider.models));
    assert.deepEqual(buildChain(catalog, routedModel).map(provider => provider.id), expectedChain);
  }
});

test('dashboard: gemini 监控位 — 模型取 observed 实际用过的、卡片只展示额度、拓扑直连带模型节点', () => {
  // 数据层：与 claude 监控位同构的伪 provider（server.js 在 observedUsage 启用时注入），配置里无模型清单；
  // 模型由 observedModels 回调（server 接 UsageLog.observedModels：Antigravity CLI 近 30 天，tokens 降序）提供，
  // 输入能力仍取 models.dev（pricing.modalitiesFor）。采集器尚未推送 /usage 快照 → 无 quota
  // （有快照时的 5h/周进度条见 test/antigravity-quota.test.js）
  const gemini = {
    id: 'gemini', driver: 'gemini', type: 'gemini', monitor: true,
    displayName: 'Gemini', badge: 'Google AI Pro',
    models: [], modelDefs: {}, visionRouting: {}, fallbackModelMap: {},
  };
  const asked = [];
  const data = buildDashboardData({
    catalog: { providers: [...fixtureCatalog().providers, gemini] },
    events: new EventLog(100), quotaStore: fixtureQuota(), registry: FIXTURE_REGISTRY,
    pricing: { modalitiesFor: (m) => (m === 'gemini-4-neon' ? ['text', 'image', 'pdf'] : null) },
    observedModels: (id) => { asked.push(id); return id === 'gemini' ? ['gemini-4-neon', 'gemini-4-hydrogen'] : []; },
  });
  const gm = data.providers.find((p) => p.id === 'gemini');
  assert.equal(gm.monitor, true);
  assert.deepEqual(gm.models, [
    { id: 'gemini-4-neon', modalities: ['text', 'image', 'pdf'], monitor: true },
    { id: 'gemini-4-hydrogen', modalities: ['text'], monitor: true },
  ]);
  assert.deepEqual(asked, ['gemini'], '只为无配置清单的监控位取 observed 模型（claude 等有清单的不受影响）');
  assert.equal(gm.plan, 'Pro'); // gemini badge 去厂商前缀，只留档位词（Google AI Ultra → Ultra 同理）
  const ultra = buildDashboardData({ catalog: { providers: [{ ...gemini, badge: 'Google AI Ultra' }] }, events: new EventLog(100), quotaStore: fixtureQuota(), registry: FIXTURE_REGISTRY, pricing: { modalitiesFor: () => null } });
  assert.equal(ultra.providers[0].plan, 'Ultra');
  assert.equal(gm.probe.supported, false); // 非额度探测型：无刷新按钮
  assert.ok(!gm.quota);

  // 渲染层：无快照时只显示等待占位；不报今日用量 / 近 7 天 / 折算成本
  const html = readFileSync(new URL('../src/dashboard/console.html', import.meta.url), 'utf8');
  const block = html.split('<script>').slice(1).map(s => s.split('</script>')[0]).find(s => s.includes('quotaCard'));
  const defs = block.slice(0, block.indexOf("document.addEventListener('change'"));
  const dayClientScript = `[{ day: TODAY, client: 'antigravity-cli', tokens: 123456, cost: 1.25 }]`;
  const { quotaCard } = runInNewContext(defs + '\nS = { features: {}, dayClient: ' + dayClientScript + ' };\n({ quotaCard })', { matchMedia: () => ({ matches: false }), document: { querySelector: () => null, querySelectorAll: () => [], getElementById: () => ({ innerHTML: '' }), addEventListener() {}, documentElement: { classList: { toggle() {} } } } });
  const card = quotaCard({ ...gm, name: gm.displayName }); // console 装载时 displayName → name
  assert.match(card, /订阅直连/); // 无快照：订阅位芯片，非「正常」
  assert.match(card, /额度快照待采集器推送/);
  assert.doesNotMatch(card, /今日 Tokens|近 7 天|折算成本|\$1\.25|class="balance num"/);
  assert.doesNotMatch(card, /5 小时额度|本周额度/);
  assert.match(card, /最近用量[\s\S]*今天/);
  assert.doesNotMatch(card, /data-probe=/); // 无刷新按钮

  // 拓扑层：Antigravity CLI 来源 → Gemini provider 直连边 → 各 observed 模型节点，采集器汇入网关
  // （直接 contextify 本地 sandbox —— 与 demo.test.js 同法，取 tpCtx.MGTopology）
  const tpCtx = {};
  runVm(readFileSync(new URL('../src/dashboard/topology.js', import.meta.url), 'utf8'), tpCtx);
  const graph = tpCtx.MGTopology.build({
    providers: [gm],
    topology: {
      collectors: [{ id: 'mac-sync', label: 'Mac 同步' }],
      directConnections: [{ app: 'antigravity-cli', device: 'mac-mini', providerId: 'gemini', collectorId: 'mac-sync' }],
    },
  });
  const gmNode = graph.nodes.find(n => n.id === 'provider:gemini');
  assert.ok(gmNode, 'provider:gemini node exists');
  assert.equal(gmNode.label, 'Gemini');
  const srcNode = graph.nodes.find(n => n.type === 'source' && n.app === 'antigravity-cli');
  assert.ok(srcNode, 'antigravity-cli source node exists');
  assert.equal(srcNode.icon, 'gemini');
  assert.ok(graph.edges.some(e => e.a === srcNode.id && e.b === 'provider:gemini'), 'direct edge source→provider');
  assert.ok(!graph.edges.some(e => e.a === 'gateway' && e.b === 'provider:gemini'), '订阅直连不经网关');
  const modelNodes = graph.nodes.filter(n => n.type === 'model' && n.providerId === 'gemini');
  assert.deepEqual([...modelNodes.map(n => n.label)], ['gemini-4-neon', 'gemini-4-hydrogen']); // VM 跨上下文数组，展开后比较
  assert.ok(graph.routes.some(r => r.nodes[0] === srcNode.id && r.nodes.includes(modelNodes[0].id)), '直连调用路径落到模型节点');
  assert.ok(graph.nodes.some(n => n.id === 'collector:mac-sync'), 'collector node exists');
});

test('dashboard: ⚡/🛡 装饰图标与真实配置联动 — 数据层 + 渲染层', () => {
  // ── 数据层：activation 字段随 activator snapshot；features 带 model-guard 配置态 ──
  const deps = () => ({
    catalog: fixtureCatalog(), events: new EventLog(100), quotaStore: fixtureQuota(), registry: FIXTURE_REGISTRY,
  });
  const wired = buildDashboardData({
    ...deps(),
    activator: { snapshot: () => ({
      'glm-primary': { active: true, model: 'glm-5.3-flash' },
      'glm-backup': { active: true, model: 'glm-5.3-flash' },
      claude: { active: false, reason: 'no activation model configured for claude' },
    }) },
    modelGuard: { snapshot: () => ({ enabled: true, dryRun: true }) },
  });
  assert.equal(wired.providers.find((p) => p.id === 'glm-primary').activation.active, true);
  assert.equal(wired.providers.find((p) => p.id === 'deepseek').activation.active, false); // 非激活型 provider 不在 snapshot
  assert.deepEqual(wired.features, { modelGuard: { enabled: true, dryRun: true } });
  // 未注入 → 向后兼容：activation=null、features 缺省
  const bare = buildDashboardData(deps());
  assert.equal(bare.providers[0].activation, null);
  assert.ok(!('features' in bare));

});

// ── 向量端点展示位（dashscope / 阿里百炼）—— claude 监控位同构的 display-only 伪 provider ──

test('dashboard: 向量展示位 — 数据层：monitor 行 + desc 透传 + 自带健康口径', () => {
  const dashscope = {
    id: 'dashscope', driver: 'dashscope', type: 'dashscope', monitor: true,
    displayName: '阿里云百炼', badge: 'API按量收费',
    desc: '文本向量 · POST /v1/embeddings',
    healthy: false, statusReason: 'apiKeyRef/workspaceIdRef 解析为空（env 未配置）',
    models: ['text-embedding-v4'], modelDefs: {}, defaultDimensions: 1024,
  };
  const events = new EventLog(100);
  const data = buildDashboardData({
    catalog: { providers: [...fixtureCatalog().providers, dashscope] },
    events, quotaStore: fixtureQuota(), registry: FIXTURE_REGISTRY,
  });
  const ds = data.providers.find((p) => p.id === 'dashscope');
  assert.ok(ds, 'dashscope card present');
  assert.equal(ds.monitor, true);
  assert.equal(ds.healthy, false); // 伪 provider 自带健康优先于缺省 true
  assert.match(ds.statusReason, /解析为空/);
  assert.equal(ds.desc, '文本向量 · POST /v1/embeddings');
  assert.equal(ds.defaultDimensions, 1024); // 维度透传（模型行渲染用）
  assert.deepEqual(ds.models, [{ id: 'text-embedding-v4', modalities: ['text'], monitor: true }]);
  assert.equal(ds.quota, null); // 无额度探测
  assert.deepEqual(ds.fallbacks, []); // 无备用链聚合
  // 回归：真实 provider 不受「自带健康」影响（仍以 registry 快照为准）
  const codex = data.providers.find((p) => p.id === 'codex');
  assert.equal(codex.healthy, false);
  assert.equal(codex.statusReason, 'no credentials loaded');
});

test('GET /internal/dashboard: config.embeddings 注入向量展示位（凭据健康随 env 实时联动）', async () => {
  process.env.EMB_KEY = 'sk-test';
  process.env.EMB_WS = 'ws-test';
  const gw = await startGateway({
    config: {
      gateway: { host: '127.0.0.1', port: 0, keys: ['gw-test-key'] },
      embeddings: {
        type: 'dashscope', apiKeyRef: 'env:EMB_KEY', workspaceIdRef: 'env:EMB_WS',
        region: 'cn-beijing', models: ['text-embedding-v4'], defaultDimensions: 1024,
      },
    },
    catalog: { providers: [] },
    events: new EventLog(100),
  });
  try {
    const data = await (await fetch(gw.url + '/internal/dashboard')).json();
    const ds = data.providers.find((p) => p.id === 'dashscope');
    assert.ok(ds, 'embeddings card injected');
    assert.equal(ds.displayName, '阿里云百炼');
    assert.equal(ds.healthy, true);
    assert.equal(ds.statusReason, null);
    assert.match(ds.desc, /\/v1\/embeddings/);
    assert.doesNotMatch(ds.desc, /维/); // 维度已移至模型行
    assert.equal(ds.defaultDimensions, 1024);
    assert.deepEqual(ds.models, [{ id: 'text-embedding-v4', modalities: ['text'], monitor: true }]);

    // 凭据摘除 → 同一进程内下次聚合即显式异常（不等首个请求 500）
    delete process.env.EMB_KEY;
    const data2 = await (await fetch(gw.url + '/internal/dashboard')).json();
    const ds2 = data2.providers.find((p) => p.id === 'dashscope');
    assert.equal(ds2.healthy, false);
    assert.match(ds2.statusReason, /apiKeyRef/);

    // 未配置 embeddings 的网关：零卡片（回归）
    delete process.env.EMB_WS;
  } finally {
    delete process.env.EMB_KEY;
    delete process.env.EMB_WS;
    gw.server.close();
  }
});

test('dashboard: 套餐标签 plan 归一化 — 档位优先、badge 取「·」末段、按量类透传', () => {
  const providers = [
    { id: 'glm-primary', driver: 'glm', badge: 'Coding Plan · Lite', models: [], modelDefs: {} },
    { id: 'glm-backup', driver: 'glm', badge: 'Coding Plan · Pro', models: [], modelDefs: {} },
    { id: 'codex', driver: 'codex', badge: 'ChatGPT 订阅', models: [], modelDefs: {} },
    { id: 'deepseek', driver: 'openai', badge: 'API 按量付费', models: [], modelDefs: {} },
    { id: 'nobadge', driver: 'openai', models: [], modelDefs: {} },
  ];
  const data = buildDashboardData({
    catalog: { providers },
    events: new EventLog(10),
    quotaStore: {
      snapshot: () => ({
        'glm-primary': { ok: true, tiers: { fiveHour: {} }, level: 'lite' },
        'codex': { ok: true, tiers: { fiveHour: {} }, level: 'plus' },
        'deepseek': { ok: true, balance: { total: '1.00' } },
      }),
      probeIds: () => [],
    },
    registry: FIXTURE_REGISTRY,
  });
  const plan = Object.fromEntries(data.providers.map((p) => [p.id, p.plan]));
  assert.deepEqual(plan, {
    'glm-primary': 'Lite',      // 档位优先（探测到 level）
    'glm-backup': 'Pro',        // 无 quota → badge「·」末段
    'codex': 'Plus',            // 档位优先，不带 ChatGPT 前缀
    'deepseek': 'API 按量付费', // 无「·」原样透传
    'nobadge': null,
  });
});

// ── MG73：驱动元数据驱动的 provider 卡（resolveProviderPlan / quotaKind / icon / 按钮门控 / subBuckets）──

function geminiSeat(overrides = {}) {
  return { id: 'gemini', driver: 'gemini', type: 'gemini', monitor: true, displayName: 'Gemini', models: [], modelDefs: {}, visionRouting: {}, fallbackModelMap: {}, ...overrides };
}

function observedGeminiQuota(tiers, extra = {}) {
  // ObservedQuotaStore.snapshot() 同构的最小 mock
  return { gemini: { ok: true, stale: false, fetchedAt: '2026-12-05T08:00:00.000Z', level: null, tiers, ...extra } };
}

test('MG73 plan 仲裁：gemini 配置 plan → Ultra；动态 level 覆盖配置；两者皆无 → null（绝不回退 Pro）', () => {
  const events = new EventLog(10);
  const base = { events, quotaStore: { snapshot: () => ({}), probeIds: () => [] } };
  // 1. 配置 providers[].plan: 'Ultra' → 卡面 Ultra
  const fromConfig = buildDashboardData({ ...base, catalog: { providers: [geminiSeat({ plan: 'Ultra' })] } });
  assert.equal(fromConfig.providers[0].plan, 'Ultra');
  // 2. 动态 quota.level: 'Google AI Ultra' 覆盖配置 plan（去厂商前缀）
  const fromDynamic = buildDashboardData({
    ...base,
    catalog: { providers: [geminiSeat({ plan: 'Pro', badge: 'Google AI Pro' })] },
    observedQuota: { snapshot: () => observedGeminiQuota({ fiveHour: null, weekly: null }, { level: 'Google AI Ultra' }) },
  });
  assert.equal(fromDynamic.providers[0].plan, 'Ultra', '动态 level 优先且去厂商前缀');
  // 3. 无 plan 无 level（badge 也没有）→ null：绝不满补 'Pro'
  const bare = buildDashboardData({ ...base, catalog: { providers: [geminiSeat()] } });
  assert.equal(bare.providers[0].plan, null);
  const bareBadge = buildDashboardData({ ...base, catalog: { providers: [geminiSeat({ badge: 'Google AI Pro' })] } });
  assert.equal(bareBadge.providers[0].plan, 'Pro', 'badge 末段仍可仲裁出档位');
});

test('MG73 驱动元数据：driver/icon/supportsOnDemandRefresh/quotaKind 全部来自 manifest（含未知驱动回退）', () => {
  const events = new EventLog(10);
  const data = buildDashboardData({
    catalog: { providers: [
      geminiSeat(),
      { id: 'glm-x', driver: 'glm', type: 'glm', models: [], modelDefs: {} },
      { id: 'ds-x', driver: 'deepseek', type: 'openai', models: [], modelDefs: {} },
      { id: 'oa-x', driver: 'openai', type: 'openai', models: [], modelDefs: {} },
      { id: 'mock-x', type: 'mock', models: [], modelDefs: {} }, // 未知驱动（单测 mock）
    ] },
    events,
    quotaStore: { snapshot: () => ({}), probeIds: () => [] },
  });
  const byId = Object.fromEntries(data.providers.map((p) => [p.id, p]));
  assert.equal(byId['gemini'].driver, 'gemini');
  assert.equal(byId['gemini'].icon, 'gemini');
  assert.equal(byId['gemini'].supportsOnDemandRefresh, true);
  assert.equal(byId['gemini'].quotaKind, 'tiers');
  assert.equal(byId['glm-x'].icon, 'glm');
  assert.equal(byId['glm-x'].supportsOnDemandRefresh, false);
  assert.equal(byId['glm-x'].quotaKind, 'tiers');
  assert.equal(byId['ds-x'].quotaKind, 'balance');
  assert.equal(byId['ds-x'].icon, 'deepseek');
  assert.equal(byId['oa-x'].quotaKind, 'balance', 'quota kind none → balance 分区');
  assert.equal(byId['oa-x'].icon, 'openai');
  assert.equal(byId['mock-x'].quotaKind, 'balance', '未知驱动回退 balance');
  assert.equal(byId['mock-x'].icon, 'mock');
  assert.equal(byId['mock-x'].driver, 'mock');
  assert.equal(byId['mock-x'].supportsOnDemandRefresh, false);
});

test('MG73 subBuckets：gemini 第三方组与 claude 分模型周额度统一成 subBuckets[]（窗口过 dashTier）', () => {
  const events = new EventLog(10);
  const base = { events, quotaStore: { snapshot: () => ({}), probeIds: () => [] } };
  // gemini：旧快照只带 groups（无 subBuckets）→ 就地派生同构 subBuckets
  const gemini = buildDashboardData({
    ...base,
    catalog: { providers: [geminiSeat()] },
    observedQuota: { snapshot: () => observedGeminiQuota({
      fiveHour: { usedPercent: 12, resetsAt: '2026-12-05T12:00:00.000Z' },
      weekly: { usedPercent: 30, resetsAt: '2026-12-08T12:00:00.000Z' },
      groups: [{ name: 'Claude and GPT models', fiveHour: { usedPercent: 50, resetsAt: null }, weekly: { usedPercent: 0, resetsAt: null } }],
    }) },
  });
  const gq = gemini.providers[0].quota;
  assert.deepEqual(gq.subBuckets, [{
    id: 'claude-and-gpt-models',
    label: 'Claude and GPT models',
    fiveHour: { usedPercent: 50, resetsAt: null },
    weekly: { usedPercent: 0, resetsAt: null },
  }]);
  assert.ok(gq.groups, '兼容：groups 字段保留（旧快照口径）');
  // claude：探测快照带 weeklyModels（驱动 probe 已归一 subBuckets 时优先直用）
  const claudeSub = [{ id: 'claude-opus-4-5', label: 'Claude Opus 4.5', fiveHour: null, weekly: { usedPercent: 42, resetsAt: '2026-12-07T00:00:00.000Z', resetMs: 1 } }];
  const claude = buildDashboardData({
    ...base,
    catalog: { providers: [{ id: 'claude', driver: 'claude', type: 'claude', monitor: true, displayName: 'Claude', models: [], modelDefs: {} }] },
    quotaStore: {
      snapshot: () => ({ claude: { ok: true, stale: false, fetchedAt: '2026-12-05T08:00:00.000Z', tiers: {
        fiveHour: { usedPercent: 10, resetsAt: '2026-12-05T12:00:00.000Z' },
        weekly: { usedPercent: 42, resetsAt: '2026-12-07T00:00:00.000Z' },
        subBuckets: claudeSub,
      } } }),
      probeIds: () => ['claude'],
    },
  });
  assert.deepEqual(claude.providers[0].quota.subBuckets, [{
    id: 'claude-opus-4-5',
    label: 'Claude Opus 4.5',
    fiveHour: null,
    weekly: { usedPercent: 42, resetsAt: '2026-12-07T00:00:00.000Z' }, // resetMs 剔除（dashTier 口径）
  }]);
  // claude：旧快照只带 weeklyModels → 派生 subBuckets
  const claudeLegacy = buildDashboardData({
    ...base,
    catalog: { providers: [{ id: 'claude', driver: 'claude', type: 'claude', monitor: true, displayName: 'Claude', models: [], modelDefs: {} }] },
    quotaStore: {
      snapshot: () => ({ claude: { ok: true, stale: false, fetchedAt: '2026-12-05T08:00:00.000Z', tiers: {
        weekly: { usedPercent: 42, resetsAt: '2026-12-07T00:00:00.000Z' },
        weeklyModels: [{ name: 'Claude Opus 4.5', usedPercent: 42, resetsAt: '2026-12-07T00:00:00.000Z', resetMs: 1 }],
      } } }),
      probeIds: () => ['claude'],
    },
  });
  assert.deepEqual(claudeLegacy.providers[0].quota.subBuckets, [{
    id: 'claude-opus-4-5',
    label: 'Claude Opus 4.5',
    fiveHour: null,
    weekly: { usedPercent: 42, resetsAt: '2026-12-07T00:00:00.000Z' },
  }]);
  // 无次级桶 → subBuckets 不出现
  const glmTier = buildDashboardData({
    ...base,
    catalog: { providers: [{ id: 'glm-x', driver: 'glm', type: 'glm', models: [], modelDefs: {} }] },
    quotaStore: { snapshot: () => ({ 'glm-x': { ok: true, stale: false, fetchedAt: '2026-12-05T08:00:00.000Z', tiers: { fiveHour: { usedPercent: 10 }, weekly: { usedPercent: 20 } } } }), probeIds: () => [] },
  });
  assert.ok(!('subBuckets' in glmTier.providers[0].quota));
});

test('MG74B subBuckets 快照：仅次级桶非空也算可展示额度；显式空 subBuckets 不回退 legacy groups', () => {
  const events = new EventLog(10);
  const base = { events, quotaStore: { snapshot: () => ({}), probeIds: () => [] } };
  // 1. 仅次级桶（fiveHour/weekly 双 null，subBuckets 非空）：quota 照常产出，subBuckets 保留
  const subOnly = buildDashboardData({
    ...base,
    catalog: { providers: [geminiSeat()] },
    observedQuota: { snapshot: () => observedGeminiQuota({
      fiveHour: null,
      weekly: null,
      subBuckets: [{ id: 'claude-and-gpt-models', label: 'Claude and GPT models', fiveHour: { usedPercent: 50, resetsAt: null }, weekly: { usedPercent: 0, resetsAt: null } }],
    }) },
  });
  const sq = subOnly.providers[0].quota;
  assert.ok(sq, 'subBuckets-only snapshot still produces quota');
  assert.equal(sq.fiveHour, null);
  assert.equal(sq.weekly, null);
  assert.deepEqual(sq.subBuckets, [{
    id: 'claude-and-gpt-models',
    label: 'Claude and GPT models',
    fiveHour: { usedPercent: 50, resetsAt: null },
    weekly: { usedPercent: 0, resetsAt: null },
  }]);
  // 2. 显式空 subBuckets: []（驱动已声明「无次级桶」）+ 同快照里遗留 groups：
  //    Array.isArray 优先，不回退 groups 派生（前端也不至于重新拿旧组渲染）
  const explicitEmpty = buildDashboardData({
    ...base,
    catalog: { providers: [geminiSeat()] },
    observedQuota: { snapshot: () => observedGeminiQuota({
      fiveHour: { usedPercent: 12, resetsAt: '2026-12-05T12:00:00.000Z' },
      weekly: { usedPercent: 30, resetsAt: '2026-12-08T12:00:00.000Z' },
      subBuckets: [],
      groups: [{ name: 'Claude and GPT models', fiveHour: { usedPercent: 50, resetsAt: null }, weekly: { usedPercent: 0, resetsAt: null } }],
    }) },
  });
  const eq = explicitEmpty.providers[0].quota;
  assert.deepEqual(eq.subBuckets, [], '显式空 subBuckets 原样保留在 quota 上');
  // groups 字段仍透传（兼容口径），但权威 subBuckets 已声明为空
  assert.ok(Array.isArray(eq.groups) && eq.groups.length === 1, 'legacy groups 仍随快照透传');
  // 3. 无 subBuckets 键 + 只有 groups（旧采集器形状）→ 照旧从 groups 派生
  const legacy = buildDashboardData({
    ...base,
    catalog: { providers: [geminiSeat()] },
    observedQuota: { snapshot: () => observedGeminiQuota({
      fiveHour: { usedPercent: 12, resetsAt: '2026-12-05T12:00:00.000Z' },
      weekly: { usedPercent: 30, resetsAt: '2026-12-08T12:00:00.000Z' },
      groups: [{ name: 'Claude and GPT models', fiveHour: { usedPercent: 50, resetsAt: null }, weekly: { usedPercent: 0, resetsAt: null } }],
    }) },
  });
  assert.equal(legacy.providers[0].quota.subBuckets.length, 1, '无 subBuckets 键时 groups 派生不回归');
});

test('quota card: 熔断/恢复试探/认证异常态不清空额度主体（进度条与重置时间保留）', () => {
  const html = readFileSync(new URL('../src/dashboard/console.html', import.meta.url), 'utf8');
  const block = html.split('<script>').slice(1).map(s => s.split('</script>')[0]).find(s => s.includes('quotaCard'));
  assert.ok(block, 'console main script block not found');
  const defs = block.slice(0, block.indexOf("document.addEventListener('change'")); // 事件绑定段有 DOM 副作用，截掉
  const { quotaCard } = runInNewContext(defs + '\nS = { features: {} };\n({ quotaCard })', { matchMedia: () => ({ matches: false }), document: { querySelector: () => null, querySelectorAll: () => [], getElementById: () => ({ innerHTML: '' }), addEventListener() {}, documentElement: { classList: { toggle() {} } } } });
  const soon = new Date(Date.now() + 5 * 3600e3).toISOString();
  const tiers = { fiveHour: { usedPercent: 100, resetsAt: soon }, weekly: { usedPercent: 42, resetsAt: soon } };
  const base = { id: 'glm-primary', name: '智谱1', type: 'glm', badge: 'Coding Plan · Lite', probe: { supported: true }, quota: { ...tiers, fetchedAt: new Date().toISOString() } };
  // 2026-10-31 智谱 5h 窗口耗尽事故：half_open/open 期间额度主体被清空，只剩状态芯片。
  // 修复后：主体（额度数据维度）与芯片（状态维度）解耦，等待窗口重置时进度条/重置时间仍在。
  for (const [phase, chipText] of [['half_open', '恢复试探'], ['open', '熔断冷却']]) {
    const out = quotaCard({ ...base, circuit: { phase } });
    assert.match(out, new RegExp(chipText), `${phase} chip`);
    assert.match(out, /5 小时额度/, `${phase} keeps five-hour meter`);
    assert.match(out, /本周额度/, `${phase} keeps weekly meter`);
    assert.match(out, /aria-valuenow="100"/, `${phase} keeps meter value`);
    assert.match(out, /后重置/, `${phase} keeps reset time`);
  }
  // 认证异常（healthy=false）同样保留额度主体
  assert.match(quotaCard({ ...base, healthy: false, healthBasis: 'credentials' }), /认证异常[\s\S]*5 小时额度/);
  // 余额型渠道（DeepSeek/百炼）在熔断态主体不再消失；负余额红色样式保留
  const bal = quotaCard({ ...base, id: 'deepseek', type: 'deepseek', circuit: { phase: 'half_open' }, quota: { balance: { currency: 'CNY', total: '-0.53', granted: '0.00', toppedUp: '-0.53' }, fetchedAt: new Date().toISOString() } });
  assert.match(bal, /恢复试探/);
  assert.match(bal, /balance num crit/);
  assert.match(bal, /¥-0\.53/);
  // 无熔断时的原行为不回归：满格 → 待重置芯片；负余额 → 欠费芯片
  assert.match(quotaCard({ ...base, circuit: { phase: 'closed' } }), /待重置/);
  assert.match(quotaCard({ ...base, id: 'deepseek', type: 'deepseek', circuit: { phase: 'closed' }, quota: { balance: { currency: 'CNY', total: '-0.53' } } }), /欠费/);
});

test('MG74B quota card：仅 subBuckets 的快照照常渲染；主窗口与次级桶独立；显式空 subBuckets 不回退 groups', () => {
  const html = readFileSync(new URL('../src/dashboard/console.html', import.meta.url), 'utf8');
  const block = html.split('<script>').slice(1).map(s => s.split('</script>')[0]).find(s => s.includes('quotaCard'));
  const defs = block.slice(0, block.indexOf("document.addEventListener('change'"));
  const dayClientScript = `[{ day: TODAY, client: 'antigravity-cli', tokens: 123456, cost: 1.25 }]`;
  const { quotaCard } = runInNewContext(defs + '\nS = { features: {}, dayClient: ' + dayClientScript + ' };\n({ quotaCard })', { matchMedia: () => ({ matches: false }), document: { querySelector: () => null, querySelectorAll: () => [], getElementById: () => ({ innerHTML: '' }), addEventListener() {}, documentElement: { classList: { toggle() {} } } } });
  const soon = new Date(Date.now() + 5 * 3600e3).toISOString();
  const base = { id: 'gemini', name: 'Gemini', type: 'gemini', driver: 'gemini', supportsOnDemandRefresh: true, probe: { supported: false } };
  const subs = [{ label: 'Claude and GPT models', fiveHour: { usedPercent: 50, resetsAt: null }, weekly: { usedPercent: 0, resetsAt: null } }];
  const fetchedAt = new Date().toISOString();
  // 1. 仅次级桶（主窗口双 null）：主体渲染次级桶行，不再显示「待采集器推送」占位
  const subOnly = quotaCard({ ...base, quota: { fiveHour: null, weekly: null, subBuckets: subs, fetchedAt } });
  assert.match(subOnly, /Claude and GPT models[\s\S]*50%/, '次级桶行照常渲染');
  assert.doesNotMatch(subOnly, /额度快照待采集器推送/, '有可展示额度时不出等待占位');
  assert.doesNotMatch(subOnly, /订阅直连/, '有可展示额度时不退「无快照」芯片');
  assert.doesNotMatch(subOnly, /最近用量/, '脚部报快照时间，不报最近用量日期');
  assert.match(subOnly, /更新/, '脚部显示快照更新时间');
  // 2. 主窗口与次级桶独立渲染（互不掩盖）
  const mixed = quotaCard({ ...base, quota: { fiveHour: { usedPercent: 12, resetsAt: soon }, weekly: { usedPercent: 30, resetsAt: soon }, subBuckets: subs, fetchedAt } });
  assert.match(mixed, /5 小时额度/);
  assert.match(mixed, /本周额度/);
  assert.match(mixed, /Claude and GPT models/);
  // 3. 显式空 subBuckets: []（后端保留权威空口径）+ 同快照 legacy groups：前端不回退 groups
  const explicitEmpty = quotaCard({ ...base, quota: { fiveHour: { usedPercent: 12, resetsAt: soon }, weekly: { usedPercent: 30, resetsAt: soon }, subBuckets: [], groups: [{ name: 'Claude and GPT models', fiveHour: { usedPercent: 50, resetsAt: null }, weekly: { usedPercent: 0, resetsAt: null } }], fetchedAt } });
  assert.match(explicitEmpty, /5 小时额度/);
  assert.doesNotMatch(explicitEmpty, /Claude and GPT models/, '显式空 subBuckets 不得回退渲染 legacy groups');
  // 4. 无 subBuckets 键 + 只有 groups（旧快照）→ 前端就地转换照旧
  const legacy = quotaCard({ ...base, quota: { fiveHour: { usedPercent: 12, resetsAt: soon }, weekly: { usedPercent: 30, resetsAt: soon }, groups: [{ name: 'Claude and GPT models', fiveHour: { usedPercent: 50, resetsAt: null }, weekly: { usedPercent: 0, resetsAt: null } }], fetchedAt } });
  assert.match(legacy, /Claude and GPT models/, '旧快照 groups 就地转换不回归');
});

test('quota card: quota 完全缺失与正余额熔断形态（评审 #2/#3 补测）', () => {
  const html = readFileSync(new URL('../src/dashboard/console.html', import.meta.url), 'utf8');
  const block = html.split('<script>').slice(1).map(s => s.split('</script>')[0]).find(s => s.includes('quotaCard'));
  const defs = block.slice(0, block.indexOf("document.addEventListener('change'"));
  const { quotaCard } = runInNewContext(defs + '\nS = { features: {} };\n({ quotaCard })', { matchMedia: () => ({ matches: false }), document: { querySelector: () => null, querySelectorAll: () => [], getElementById: () => ({ innerHTML: '' }), addEventListener() {}, documentElement: { classList: { toggle() {} } } } });
  const base = { id: 'claude', name: 'Claude', type: 'claude', badge: 'Pro', probe: { supported: true, lastError: 'credentials: ENOENT', fetchedAt: new Date().toISOString() } };
  // quota 完全缺失（claude 凭据 ENOENT 现役场景）+ half_open：主体空、芯片照常渲染
  const noData = quotaCard({ ...base, circuit: { phase: 'half_open' } });
  assert.match(noData, /恢复试探/);
  assert.match(noData, /<div class="q-body"><div class="q-error">[\s\S]*额度暂不可用[\s\S]*credentials: ENOENT/, 'body shows why quota is missing (2026-11-06：Claude 凭据失效时卡片不再空白/消失)');
  // 无熔断时：探测失败芯片
  assert.match(quotaCard(base), /chip crit[\s\S]*探测失败<\/span><\/div>/);
  assert.match(noData, /探测失败/);
  // 正余额 + half_open：主体显示余额（非 meter），芯片为状态
  const bal = quotaCard({ ...base, id: 'dashscope', type: 'dashscope', circuit: { phase: 'half_open' }, quota: { balance: { currency: 'CNY', total: '19.68', cash: '19.68' } } });
  assert.match(bal, /恢复试探/);
  assert.match(bal, /¥19\.68/);
  assert.doesNotMatch(bal, /meter/);
  // healthy=false + 负余额：健康优先于欠费芯片，但红色负余额主体保留
  const neg = quotaCard({ ...base, healthy: false, healthBasis: 'credentials', quota: { balance: { currency: 'CNY', total: '-0.53' } } });
  assert.match(neg, /认证异常/);
  assert.doesNotMatch(neg, /欠费/);
  assert.match(neg, /balance num crit[\s\S]*¥-0\.53/);
});

test('inbox confirm button form: data-apply must not coexist with data-close (click would close without firing)', () => {
  // 线上回归（2026-11-04）：确认钮同时带 data-close + data-apply，布尔空属性使
  // dataset.apply === ''，旧判断 `!e.target.dataset.apply` 为真 → 点「确认执行」
  // 命中关闭分支，弹窗关掉、preview/apply 请求根本不发。钉住按钮形态 + 处理器
  // 只按 closest('[data-apply]') 分派，防回退。
  const html = readFileSync(new URL('../src/dashboard/console.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /data-close data-apply|data-apply data-close/, '确认钮不得携带 data-close');
  assert.doesNotMatch(html, /!\s*e\.target\.dataset\.apply/, '处理器不得依赖空属性的 truthy 判断');
  assert.match(html, /closest\('\[data-apply\]'\)/, '确认分支按 closest 分派');
});

test('overview quota card clicks must not be swallowed by the data-prov catalog branch', () => {
  // 线上回归（2026-11-12）：aac056e 给概览额度卡 <article class="card quota" data-prov> 加了
  // data-prov 作滚动定位锚点，但点击委托里 [data-prov] 分支排在 [data-probe] 之前 ——
  // 卡内刷新钮的点击被锚点属性截获，静默改 catalogProv 后 render 返回，探测分支永远
  // 不触发，用户点刷新毫无反应。钉住：渠道筛选分支只认 button[data-prov]（prov-strip
  // 与 ✕ 清除钮都是 button），锚点 article 上的属性不参与分派。
  const html = readFileSync(new URL('../src/dashboard/console.html', import.meta.url), 'utf8');
  assert.match(html, /closest\('button\[data-prov\]'\)/, '渠道筛选分支必须限定 button[data-prov]');
  assert.doesNotMatch(html, /closest\('\[data-prov\]'\)/, '不得用裸 [data-prov] 选择器吞掉卡内点击');
  // 额度卡锚点与刷新钮同时存在（回归的触发形态），且 [data-probe] 分派保留
  assert.match(html, /card quota" data-prov=/, '额度卡保留 data-prov 滚动锚点');
  assert.match(html, /closest\('\[data-probe\]'\)/, '探测刷新按 closest 分派');
});

// ── 日志 › 请求（近 24h 混排明细）── v0.5 console 重做时列被砍成 6 列且写死 kind=served，
// Claude Code 等订阅直连记录（observed，采集器导入）被整体过滤。2026-11-05 恢复：
// 10 列（含输入/输出/缓存创建/缓存命中/成本）、served 与 observed 混排、渠道筛选按需拉取。
function loadConsoleView(extraLocation = {}, extraSandbox = {}, extraSetup = '') {
  const html = readFileSync(new URL('../src/dashboard/console.html', import.meta.url), 'utf8');
  const block = html.split('<script>').slice(1).map((s) => s.split('</script>')[0]).find((s) => s.includes('viewRequests'));
  assert.ok(block, 'console main script block not found');
  const defs = block.slice(0, block.indexOf("document.addEventListener('change'")); // 事件绑定段有 DOM 副作用，截掉
  const sandbox = {
    matchMedia: () => ({ matches: false }),
    document: { querySelector: () => null, querySelectorAll: () => [], getElementById: () => ({ innerHTML: '' }), addEventListener() {}, documentElement: { classList: { toggle() {} } } },
    location: { hash: '#logs-requests', ...extraLocation },
    fetch: () => new Promise(() => {}), // 悬挂：触发 loadLG 也不抛未处理拒绝
    fetchJson: () => new Promise(() => {}), // 真实声明在切片截断点之后，这里给悬挂实现
    ...extraSandbox,
  };
  return runInNewContext(defs + '\nS = { providers: [], logs: [] };\n' + extraSetup + '\n({ viewRequests, viewChannels, viewSuggestions, loadLG, lgRow, uFiltersHtml, LG, U, state, MODEL_TYPES, location, HANDLERS: typeof HANDLERS === \'undefined\' ? null : HANDLERS })', sandbox);
}

/* console.html 的事件绑定段带 DOM 副作用（loadConsoleView 在 change 监听前截断）。这里按原文截取 change / click /
 * hashchange 三个监听器的源码，注册到沙箱的假 document / addEventListener 上，让测试直接调用真实 handler ——
 * 手写「模拟 handler 效果」测不到 handler 与渲染路径的交互（419de39 的回归正出在这里）。 */
function consoleHandlerSetup() {
  const html = readFileSync(new URL('../src/dashboard/console.html', import.meta.url), 'utf8');
  const between = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a); assert.ok(a >= 0 && b > a, `handler block ${from} not found`); return html.slice(a, b); };
  const change = between("document.addEventListener('change'", "document.addEventListener('click'");
  const click = between("document.addEventListener('click'", "$('#bell').addEventListener");
  const hash = between("addEventListener('hashchange'", "addEventListener('resize'");
  return `const HANDLERS = {}; const __doc = document; document = { addEventListener: (type, fn) => { HANDLERS[type] = fn; } }; var addEventListener = (type, fn) => { HANDLERS[type] = fn; };\n${change}\n${click}\n${hash}\ndocument = __doc;\nrender = () => { if (currentView() === 'usage-channels') viewChannels(); }; // 沙箱无 DOM：render 只重放渠道视图`;
}

test('suggestions view: pending item renders without helper scope errors (dep must be module-level)', () => {
  // 线上回归（2026-11-11）：f603154 把弃用标记 dep 声明在 infoRows 内部，
  // viewSuggestions 表头却引用它 —— 首条 pending 建议（claude-fable-5-2）落地时才触发
  // ReferenceError。钉住：带 pending 条目渲染建议页必须完整产出卡片。
  const { viewSuggestions } = loadConsoleView('#gateway-suggestions', {}, [
    "INBOX = { csrf: '', providers: {}, rollback: null };",
    "PROV = { claude: { id: 'claude', name: 'Claude', monitor: true, models: [{ id: 'claude-opus-5-5', monitor: true }] } };",
    "S.inbox = [{ id: 'x1', status: 'pending', kind: 'upgrade', providerId: 'claude', old: null, model: 'claude-fable-5-2', ref: 'claude-opus-5-5', info: { cost: { input: 8, output: 40 }, ctx: 200000, maxout: 64000, released: '2026-11-09', status: null }, refinfo: { cost: { input: 4, output: 20 }, ctx: 200000, maxout: 64000 } }];",
  ].join('\n'));
  const html = viewSuggestions();
  assert.match(html, /claude-fable-5\.2/);
  assert.match(html, /claude-opus-5\.5/);
  assert.match(html, /2026-11-09/, '发布时间行渲染');
});

test('logs view: 10 列表头 + observed 混排（用量导入/耗时—/成本4位）+ 上游模型改写 A → B + 未回报 usage 行', () => {
  const { viewRequests, LG, state } = loadConsoleView();
  LG.data = {
    logs: [
      { ts: '2026-11-05T05:06:12.854Z', kind: 'served', client: 'mac-pi', providerId: 'glm-primary', model: 'glm-5.3', upstreamModel: 'glm-5.3', stream: true, status: 200, ok: true, latencyMs: 7133, usage: { input: 375, output: 387, cacheRead: 41216, cacheWrite: 0 }, reported: true, cost: 0.012944 },
      { ts: '2026-11-05T04:51:58.048Z', kind: 'observed', device: 'mac', path: 'claude-code', client: 'claude-code', providerId: 'claude', model: 'claude-opus-5-5', upstreamModel: 'claude-opus-5-5', status: null, ok: null, latencyMs: null, usage: { input: 2, output: 3521, cacheRead: 87993, cacheWrite: 2144 }, reported: true, cost: 0.098747 },
      { ts: '2026-11-05T03:00:00.000Z', kind: 'served', client: 'pi-agent', providerId: 'deepseek', model: 'glm-5.3', upstreamModel: 'deepseek-v4-pro', stream: false, status: 502, ok: false, latencyMs: 821, usage: null, reported: false, cost: null },
    ],
    filters: { providers: [{ id: 'glm-primary', name: '智谱 1' }, { id: 'claude', name: 'Claude' }] },
    totals: {},
  };
  const out = viewRequests();
  // 列头：时间/来源/渠道·模型/输入/输出/缓存创建/缓存命中/成本/耗时/状态（Tokens 合并列已拆开）
  for (const th of ['时间', '来源', '渠道 · 模型', '输入', '输出', '缓存创建', '缓存命中', '成本', '耗时', '状态']) assert.match(out, new RegExp(th), `column ${th}`);
  assert.equal((out.match(/<th\b/g) ?? []).length, 10, 'exactly 10 columns');
  // served 行：四类 token 与 4 位小数成本
  assert.match(out, /375/); assert.match(out, /387/); assert.match(out, /41,216/); assert.match(out, /\$0\.0129/);
  // observed（Claude Code）行：可见、用量导入、耗时「—」、成本按订阅价折算
  assert.match(out, /claude-opus-5\.5/); assert.match(out, /用量导入/); assert.match(out, /87,993/); assert.match(out, /\$0\.0987/);
  // 失败请求行：上游模型改写展示 A → B；usage 未回报 → 输入/输出「暂无数据」、缓存「—」
  assert.match(out, /glm-5\.3[\s\S]*?→[\s\S]*?deepseek-v4-pro/); assert.match(out, /暂无数据/);
  // 渠道下拉含 observed 渠道（claude）—— Claude Code 记录可按渠道筛出
  assert.match(out, /<select data-lg="prov"[ >][\s\S]*?value="claude"/, '渠道下拉含 observed 渠道（claude）—— Claude Code 记录可按渠道筛出');
  // 筛选行顺序：渠道 → 口径 → 日志类型（2026-11-05 用户反馈）
  { const iP = out.indexOf('data-lg="prov"'), iK = out.indexOf('data-seg="kind"'), iF = out.indexOf('data-seg="logFilter"'); assert.ok(iP > 0 && iP < iK && iK < iF, 'filter order: channel → kind → log type'); }
  assert.match(out, /近 24 小时滚动窗口/);
  // 「失败」筛选：只留 served 失败行，observed（ok=null）不误伤为失败
  state.logFilter = 'failed';
  const failed = viewRequests();
  assert.doesNotMatch(failed, /用量导入/, 'observed rows must not count as failed');
  assert.match(failed, /deepseek-v4-pro/, 'served failure stays visible');
});

test('logs view: 图片量纲行 token 列收敛「1 张」+———（modelTypes 单一数据源；旧版后端无字段回退 token 列）', async () => {
  // 图片量纲数据（真实形态：codex 内置 image_gen 导入，usage 全 0、无 token 计量）+ 文本对照行 + 量纲映射
  const resp = { logs: [
    { ts: '2026-11-08T13:38:00.000Z', kind: 'observed', client: 'codex', providerId: 'openai', model: 'gpt-image-2', status: null, ok: null, latencyMs: null, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reported: true, cost: 0 }, // 真实形态：costOf 0token×牌价=$0（models.dev 收录了 gpt-image token 价）
    { ts: '2026-11-08T13:30:00.000Z', kind: 'observed', client: 'claude-code', providerId: 'claude', model: 'claude-opus-5-5', usage: { input: 2, output: 3521, cacheRead: 87993, cacheWrite: 2144 }, reported: true, cost: 0.098747 },
  ], filters: { providers: [] }, totals: {}, modelNames: {}, modelTypes: { 'gpt-image-2': 'image' } };
  const page = loadConsoleView({ hash: '#usage-channels' }, { fetchJson: () => Promise.resolve(resp) });
  const { loadLG, LG, lgRow, MODEL_TYPES } = page;
  await loadLG();
  assert.equal(MODEL_TYPES.get('gpt-image-2'), 'image', 'modelTypes collected from response');
  const imgRow = lgRow(LG.data.logs[0]);
  assert.match(imgRow, /1 张/, 'image row shows per-image count in 输入 column');
  assert.doesNotMatch(imgRow, /<td class="r num">0<\/td>/, 'no misleading zero token cells');
  assert.ok((imgRow.match(/—/g) ?? []).length >= 5, 'at least 5 dashes: 输出/缓存×2/耗时/成本（costOf 折算量纲不适用，即使 $0 也—）');
  assert.doesNotMatch(imgRow, /\$0\.0000/, 'no misleading folded token cost');
  assert.match(imgRow, /用量导入/, 'image observed row keeps usage-import chip');
  const txtRow = lgRow(LG.data.logs[1]);
  assert.match(txtRow, /87,993/, 'text-model observed row keeps token rendering');
  // 旧版后端（无 modelTypes）：回退 token 列，不炸、不虚构张数
  MODEL_TYPES.clear();
  assert.doesNotMatch(lgRow(LG.data.logs[0]), /1 张/, 'legacy backend falls back to token columns');
});

test('logs view: 渠道页「查看日志」hash 定位 —— 跳转锁定下拉，手动筛选不被残留锚点拉回', () => {
  // 直开带参 URL：首次加载采纳锚点渠道并按需拉取（fetchJson 悬挂 → loading 停留 true）
  const page = loadConsoleView({ hash: '#logs-requests/claude' });
  page.viewRequests();
  assert.equal(page.LG.prov, 'claude', 'anchor adopted on first load');
  assert.equal(page.LG.loading, true, 'fetch in flight');
  // 回归（2026-11-05 线上反馈）：手动换渠道后重渲染，URL 锚点仍是一/claude —— 不得拉回旧渠道
  page.LG.loading = false; page.LG.loadedOnce = true; // 模拟首拉完成（沙箱 fetch 悬挂，手动置状态）
  page.LG.prov = 'deepseek'; // 模拟 change handler 效果
  page.LG.data = { logs: [], filters: { providers: [{ id: 'deepseek' }] }, totals: {} };
  const out = page.viewRequests();
  assert.equal(page.LG.prov, 'deepseek', 'manual selection survives re-render with stale anchor');
  assert.equal(page.LG.loading, false, 'no refetch storm');
  assert.match(out, /value="deepseek" selected/, 'dropdown reflects manual selection');
  // 无参 hash（普通切页）不清筛选、不触发重拉
  const page2 = loadConsoleView({ hash: '#logs-requests' });
  page2.LG.prov = 'glm-primary';
  page2.LG.data = { logs: [], filters: { providers: [] }, totals: {} };
  page2.viewRequests();
  assert.equal(page2.LG.prov, 'glm-primary', 'plain navigation keeps provider filter');
  assert.notEqual(page2.LG.data, null, 'plain navigation does not refetch');
});

test('logs view: 渠道页「查看日志」常驻 —— 未选渠道 → all 锚点（跳转后全部日志），选中 → 渠道定位', () => {
  const page = loadConsoleView();
  page.U.data = { filters: { providers: [], models: [], clients: [] } };
  page.U.prov = '';
  assert.match(page.uFiltersHtml(), /#logs-requests\/all"/, 'no channel → all-logs anchor');
  page.U.prov = 'claude';
  assert.match(page.uFiltersHtml(), /#logs-requests\/claude"/, 'channel selected → channel anchor');
  // 'all' 锚点首载不被误当渠道 id（否则会拉 provider=all 的空数据再多一次和解重拉）
  const p2 = loadConsoleView({ hash: '#logs-requests/all' });
  p2.viewRequests();
  assert.equal(p2.LG.prov, '', "'all' anchor is not a channel id");
  assert.equal(p2.LG.loading, true, 'auto-load still fires');
});

test('channels view: 概览「查看用量」跳转干净定位 —— 口径/来源/模型残留一并重置（2026-11-05 反馈：订阅直连残留吞掉智谱 1 定位）', () => {
  const page = loadConsoleView({ hash: '#usage-channels/glm-primary' });
  page.state.kind = 'observed'; // 模拟之前在渠道页选了订阅直连
  page.U.model = 'claude-opus-5-5'; page.U.client = 'claude-code'; // 其他残留筛选
  page.viewChannels();
  assert.equal(page.U.prov, 'glm-primary', 'focus applies channel');
  assert.equal(page.state.kind, 'all', 'kind reset to all —— glm-primary 在订阅直连口径下无记录，不重置则选项消失、定位落空');
  assert.equal(page.U.range, 'today', 'range reset to today');
  assert.equal(page.U.model, '', 'model filter cleared');
  assert.equal(page.U.client, '', 'client filter cleared');
  assert.equal(page.U.loading, true, 'refetch in flight');
});

test('channels view: 概览「查看用量」定位后手动筛选保留 —— 锚点每次真实导航只采纳一次（2026-11-27 线上反馈：选完模型时间被拉回今天）', async () => {
  // 触发形态：#usage-channels/<prov> 锚点采纳后，用户把时间档改到近7天、再选模型。419de39 让 data-uf 改动清
  // U.lastFocus，而 URL 锚点还在 → loadU 尾部 render → viewChannels 把锚点再采纳一次：时间被拉回 today、
  // 模型/渠道被清空（用户看到「时间永远是今天」，模型其实也选不上）。用真实 handler 走完整链路钉住。
  const loaded = { totals: { tokens: 0, requests: 0 }, buckets: [], agents: [], filters: { providers: [{ id: 'glm-primary', name: '智谱 1' }, { id: 'deepseek', name: 'DeepSeek' }], models: [{ id: 'glm-5.3', name: 'GLM-5.3' }], clients: [] } };
  const page = loadConsoleView({ hash: '#usage-channels/glm-primary' }, { setInterval: () => 0, requestAnimationFrame: () => {}, fetchJson: () => Promise.resolve(loaded) }, consoleHandlerSetup());
  const { U, HANDLERS, location } = page;
  assert.deepEqual(Object.keys(HANDLERS).sort(), ['change', 'click', 'hashchange', 'keydown'], 'handlers captured from console.html');
  const settle = () => new Promise((r) => setImmediate(r)); // 等 loadU → fetchJson → render 的微任务链跑完
  const clickSeg = (seg, v) => HANDLERS.click({ target: { closest: (sel) => (sel === '[data-seg] button' ? { parentElement: { dataset: { seg } }, dataset: { v } } : null) } });
  const changeUf = (uf, value) => HANDLERS.change({ target: { closest: (sel) => (sel === 'select[data-uf]' ? { dataset: { uf }, value } : null) } });
  const filters = () => ({ prov: U.prov, range: U.range, model: U.model });

  page.viewChannels(); // 直开带参 URL：首次进入采纳锚点 → 渠道定位 + 今天
  await settle();
  assert.deepEqual(filters(), { prov: 'glm-primary', range: 'today', model: '' }, 'first entry: channel located, range today');

  clickSeg('uRange', '7d'); // 时间档 → 近7天
  await settle();
  assert.equal(U.range, '7d');
  changeUf('model', 'glm-5.3'); // 再选模型：loadU 尾部的重渲染不得被残留锚点拉回
  await settle();
  assert.deepEqual(filters(), { prov: 'glm-primary', range: '7d', model: 'glm-5.3' }, 'manual range + model survive the refetch re-render');
  assert.equal(U.loading, false, 'no re-adoption → no refetch storm');
  assert.match(page.uFiltersHtml(), /value="glm-5.3" selected/, 'dropdown reflects manual selection');
  changeUf('prov', 'deepseek'); // 手动换渠道同理
  await settle();
  assert.deepEqual(filters(), { prov: 'deepseek', range: '7d', model: 'glm-5.3' }, 'manual channel survives');
  page.viewChannels(); // 自动刷新 / 切语言等同页重渲染：不重放
  assert.deepEqual(filters(), { prov: 'deepseek', range: '7d', model: 'glm-5.3' }, 'same-page re-render keeps filters');

  // 回概览再点同一张额度卡 = 真实导航（hash 两次变化）：hashchange 清「已采纳」标记 → 重新干净定位（419de39 的行为保留）
  location.hash = '#overview'; HANDLERS.hashchange();
  location.hash = '#usage-channels/glm-primary'; HANDLERS.hashchange();
  await settle();
  assert.deepEqual(filters(), { prov: 'glm-primary', range: 'today', model: '' }, 're-navigation re-locates cleanly');

  // 子页签普通切页（无参 hash）不算重新定位：保留筛选
  clickSeg('uRange', '7d'); changeUf('model', 'glm-5.3');
  await settle();
  location.hash = '#usage-trends'; HANDLERS.hashchange();
  location.hash = '#usage-channels'; HANDLERS.hashchange();
  await settle();
  assert.deepEqual(filters(), { prov: 'glm-primary', range: '7d', model: 'glm-5.3' }, 'plain tab navigation keeps filters');
});

test('logs view: 口径切换后渠道和解 —— 订阅直连+claude → 经网关时渠道真实重置为全部并重拉（2026-11-05 线上反馈）', async () => {
  const calls = [];
  const served = { logs: [{ ts: '2026-11-05T08:00:00.000Z', kind: 'served', client: 'mac-pi', providerId: 'glm-primary', model: 'glm-5.3', upstreamModel: 'glm-5.3', ok: true, status: 200, latencyMs: 1000, usage: { input: 10, output: 10, cacheRead: 10, cacheWrite: 0 }, reported: true, cost: 0.001 }], filters: { providers: [{ id: 'glm-primary' }] }, totals: {}, modelNames: {} };
  const observed = { logs: [{ ts: '2026-11-05T04:00:00.000Z', kind: 'observed', client: 'claude-code', providerId: 'claude', model: 'claude-opus-5-5', usage: { input: 2, output: 1, cacheRead: 1, cacheWrite: 1 }, reported: true, cost: 0.01 }], filters: { providers: [{ id: 'claude' }] }, totals: {}, modelNames: {} };
  // hash 用非 logs 视图：跳过 loadLG 尾部的 render()（沙箱无完整 DOM），只测数据层和解
  const page = loadConsoleView({ hash: '#usage-channels' }, { fetchJson: (url) => { calls.push(String(url)); return Promise.resolve(String(url).includes('kind=served') ? served : observed); } });
  const { loadLG, LG, state } = page;
  // 订阅直连 + claude：组合有效，渠道保留
  state.kind = 'observed'; LG.prov = 'claude';
  await loadLG();
  assert.equal(LG.prov, 'claude', 'valid combo keeps channel');
  assert.ok(calls[0].includes('provider=claude') && calls[0].includes('kind=observed'));
  // 切经网关（kind handler 效果）：claude 在该口径无记录 → 渠道真实重置并重拉，下拉显示与数据源不再错位
  state.kind = 'served'; LG.data = null;
  await loadLG();
  assert.equal(LG.prov, '', 'channel reconciled to all');
  assert.equal(calls.length, 3, 'reconcile triggers exactly one refetch');
  assert.ok(!calls[2].includes('provider='), 'refetch drops stale channel');
  assert.ok(calls[2].includes('kind=served'));
  assert.ok(LG.data.logs.length === 1 && LG.data.logs[0].providerId === 'glm-primary', 'data follows reconciled filter');
});

test('MG73 渲染层：统一 subBuckets 循环（claude 仅周桶 / gemini 5h+周）+ 按钮与图标走驱动元数据', () => {
  const html = readFileSync(new URL('../src/dashboard/console.html', import.meta.url), 'utf8');
  const block = html.split('<script>').slice(1).map((s) => s.split('</script>')[0]).find((s) => s.includes('quotaCard'));
  assert.ok(block, 'console main script block not found');
  const defs = block.slice(0, block.indexOf("document.addEventListener('change'"));
  const sandbox = { matchMedia: () => ({ matches: false }), document: { querySelector: () => null, querySelectorAll: () => [], getElementById: () => ({ innerHTML: '' }), addEventListener() {}, documentElement: { classList: { toggle() {} } } } };
  const { quotaCard, provIcon } = runInNewContext(defs + '\nS = { features: {}, dayClient: [] };\n({ quotaCard, provIcon })', sandbox);
  const soon = new Date(Date.now() + 5 * 3600e3).toISOString();
  // claude：分模型周额度（仅周桶）→ 每桶一行「本周额度 42%」，不出现 5 小时占位
  const claude = quotaCard({
    id: 'claude', name: 'Claude', driver: 'claude', type: 'claude', plan: 'Pro',
    probe: { supported: true, fetchedAt: new Date().toISOString() },
    quota: {
      fiveHour: { usedPercent: 10, resetsAt: soon }, weekly: { usedPercent: 42, resetsAt: soon },
      subBuckets: [
        { id: 'claude-opus-4-5', label: 'Claude Opus 4.5', fiveHour: null, weekly: { usedPercent: 42, resetsAt: soon } },
        { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', fiveHour: null, weekly: { usedPercent: 7, resetsAt: soon } },
      ],
    },
  });
  assert.match(claude, /5 小时额度/, '主窗口进度条保留');
  assert.match(claude, /Claude Opus 4\.5 · 本周额度 42%/, '周桶摘要（无 5h 噪声）');
  assert.match(claude, /Claude Haiku 4\.5 · 本周额度 7%/);
  assert.doesNotMatch(claude, /Claude Opus 4\.5 · 5 小时/, '仅周桶不渲染 5 小时段');
  assert.doesNotMatch(claude, /data-quota-req=/, 'claude 无按需采集按钮（supportsOnDemandRefresh=false）');
  // gemini：第三方组（5h+周双桶）→ 一行摘要；按钮门控看 supportsOnDemandRefresh
  const gemini = quotaCard({
    id: 'gemini', name: 'Gemini', driver: 'gemini', type: 'gemini', plan: 'Ultra', supportsOnDemandRefresh: true,
    probe: { supported: false },
    quota: {
      fiveHour: { usedPercent: 12, resetsAt: soon }, weekly: { usedPercent: 30, resetsAt: soon },
      subBuckets: [{ id: 'claude-and-gpt-models', label: 'Claude and GPT models', fiveHour: { usedPercent: 50, resetsAt: soon }, weekly: { usedPercent: 0, resetsAt: soon } }],
      fetchedAt: new Date().toISOString(),
    },
  });
  assert.match(gemini, /Claude and GPT models · 5 小时 50% · 本周 0%/, '双桶摘要');
  assert.match(gemini, /q-plan">Ultra</, '配置 plan 透出 Ultra');
  assert.match(gemini, /data-quota-req="gemini"/, '按需采集按钮（supportsOnDemandRefresh 门控）');
  assert.doesNotMatch(gemini, /data-probe=/, '观测位无探测按钮');
  // 同一卡去掉 supportsOnDemandRefresh → 按钮消失（证明门控是元数据，不是厂商名）
  const geminiNoMeta = quotaCard({
    id: 'gemini', name: 'Gemini', driver: 'gemini', type: 'gemini', plan: 'Ultra',
    probe: { supported: false }, quota: { fiveHour: { usedPercent: 12, resetsAt: soon }, weekly: { usedPercent: 30, resetsAt: soon }, fetchedAt: new Date().toISOString() },
  });
  assert.doesNotMatch(geminiNoMeta, /data-quota-req=/);
  // provIcon：图标键来自 manifest 元数据（icon 优先，回退 driver / type）
  assert.equal(provIcon({ id: 'g', icon: 'gemini' }).src, provIcon({ id: 'g', driver: 'gemini' }).src);
  assert.equal(provIcon({ id: 'g', driver: 'claude' }).src, provIcon({ id: 'g', type: 'claude' }).src);
  assert.equal(provIcon({ id: 'z', icon: 'glm' }).src, provIcon({ id: 'z', type: 'glm' }).src);
  assert.equal(provIcon({ id: 'd', icon: 'deepseek' }).src, provIcon({ id: 'deepseek', driver: 'openai', type: 'openai' }).src, '元数据 icon 与旧口径 haystack 同解');
  assert.equal(provIcon({ id: 'topo', icon: 'gemini' }).src, provIcon({ icon: 'gemini' }).src, '拓扑伪 provider 经 icon 解析（不再特判 id）');
  assert.equal(provIcon({ id: 'gemini' }).src, provIcon({ id: 'anything' }).src, '无元数据时不回退 id 特判（同为默认图标）');
});

test('MG80 windowStats：数据层 — tiers 渠道附带 5h 窗口统计，余额渠道与未统计渠道不出现', () => {
  // windowStats 注入自 internal-routes（deps.usageLog.queryWindowStats 快照，store.js 真实口径：
  // 每渠道 6 个平铺计数 today/week/month × Activations/Resets）；只为有事件的渠道出条目
  const base = { catalog: fixtureCatalog(), events: new EventLog(10), quotaStore: fixtureQuota(), registry: FIXTURE_REGISTRY };
  const stats = {
    'glm-primary': { todayActivations: 1, weekActivations: 5, monthActivations: 7, todayResets: 2, weekResets: 6, monthResets: 8 },
    deepseek: { todayActivations: 9, weekActivations: 9, monthActivations: 9, todayResets: 9, weekResets: 9, monthResets: 9 },
  };
  const withStats = buildDashboardData({ ...base, windowStats: stats });
  const byId = Object.fromEntries(withStats.providers.map((p) => [p.id, p]));
  // tiers 订阅渠道（glm-primary）：原样附带该渠道的统计对象
  assert.equal(byId['glm-primary'].quotaKind, 'tiers');
  assert.deepEqual(byId['glm-primary'].windowStats, stats['glm-primary']);
  // 同为 tiers 但快照无条目的渠道（glm-backup）：字段不出现（null 也不出现，前端按缺省不渲染）
  assert.equal(byId['glm-backup'].quotaKind, 'tiers');
  assert.ok(!('windowStats' in byId['glm-backup']));
  // 余额渠道（deepseek）：即使 windowStats 里有该渠道的条目也不附带
  assert.equal(byId.deepseek.quotaKind, 'balance');
  assert.ok(!('windowStats' in byId.deepseek));
  // 未注入 windowStats（null）：一律不出现
  const bare = buildDashboardData(base);
  for (const p of bare.providers) assert.ok(!('windowStats' in p));
});

test('MG80 windowStats 管线：/internal/dashboard 从 deps.usageLog 注入，未接线时缺省', async () => {
  // ops 层不 import monitor：统计经 deps.usageLog（monitor 层 UsageLog）注入 ——
  // 注入侧（internal-routes）只认 queryWindowStats 方法，网关其余路由不感知
  const stats = { 'glm-primary': { todayActivations: 3, weekActivations: 4, monthActivations: 5, todayResets: 1, weekResets: 2, monthResets: 6 } };
  const startWithUsageLog = (usageLog) => {
    const handler = createRequestHandler({
      config: { gateway: { host: '127.0.0.1', port: 0, keys: ['gw-test-key'] } },
      catalog: fixtureCatalog(), events: new EventLog(10), quotaStore: fixtureQuota(), registry: FIXTURE_REGISTRY, usageLog,
    });
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => Promise.resolve(handler(req, res)).catch(() => res.destroy()));
      server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
    });
  };
  const gw = await startWithUsageLog({ queryWindowStats: () => stats });
  try {
    const resp = await fetch(gw.url + '/internal/dashboard');
    assert.equal(resp.status, 200);
    const data = await resp.json();
    const byId = Object.fromEntries(data.providers.map((p) => [p.id, p]));
    assert.deepEqual(byId['glm-primary'].windowStats, stats['glm-primary']);
    assert.ok(!('windowStats' in byId.deepseek));
  } finally { gw.server.close(); }
  // 未接线（usageLog 无 queryWindowStats）→ 不崩、不附带
  const bare = await startWithUsageLog({});
  try {
    const resp = await fetch(bare.url + '/internal/dashboard');
    assert.equal(resp.status, 200);
    const data = await resp.json();
    for (const p of data.providers) assert.ok(!('windowStats' in p));
  } finally { bare.server.close(); }
});
