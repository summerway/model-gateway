// internal-activator-gemini-endpoints.test.js — /internal/activator/gemini/claim|result
// 端点契约（Mac 采集器拉模式）：私网放行、无 claimId 的 result 400、坏 JSON 400、
// store 未接线 501、claim/report 透传到 WindowActivator（状态机真源）。

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequestHandler } from '../src/gateway/router.js';
import { EventLog } from '../src/events.js';
import { WindowActivator } from '../src/ops/jobs/window-activator.js';
import { ObservedQuotaStore } from '../src/monitor/observed-quota.js';

const GEMINI = { id: 'gemini', type: 'gemini', displayName: 'Gemini', models: [] };
const GEMINI_ALT = { id: 'gemini-alt', driver: 'gemini', activation: { model: 'auto' } };
const CLAUDE = { id: 'claude', driver: 'claude' };

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => Promise.resolve(handler(req, res)).catch(() => res.destroy()));
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function setup({ clock, withStore = true, activate = {} } = {}) {
  const events = new EventLog();
  const store = new ObservedQuotaStore({ file: null, now: () => clock.t });
  store.set('gemini', { fiveHour: null, weekly: { usedPercent: 19, resetsAt: null }, groups: [], fetchedAt: new Date(clock.t).toISOString() });
  const activator = new WindowActivator({
    providers: [GEMINI],
    jobs: { activate: { geminiModel: 'gemini-4-hydrogen-low', ...activate } },
    quotaProbe: null,
    events,
    observedQuota: store,
    now: () => clock.t,
  });
  const handler = createRequestHandler({
    config: { gateway: { keys: ['gw-test-key'], timeouts: {} }, providers: [] },
    catalog: { providers: [] },
    events,
    quotaStore: { snapshot: () => ({}) },
    activatorStore: withStore
      ? {
          snapshot: () => activator.snapshot(),
          claim: (...args) => activator.claim(...args),
          report: (...args) => activator.report(...args),
        }
      : {},
  });
  const srv = await startServer(handler);
  return { srv, activator, events, url: srv.url };
}

async function setupTokenAuth({ clock } = {}) {
  // token 模式（生产形态）：采集器设备 key 走 gateInternal
  const events = new EventLog();
  const store = new ObservedQuotaStore({ file: null, now: () => clock.t, geminiProviderId: GEMINI_ALT.id });
  store.set('gemini', { fiveHour: null, weekly: { usedPercent: 19, resetsAt: null }, groups: [], fetchedAt: new Date(clock.t).toISOString() });
  const activator = new WindowActivator({
    providers: [GEMINI_ALT, CLAUDE],
    pricing: { costFor: model => model === 'gemini-4-hydrogen' ? { input: 1, output: 1 } : null },
    quotaProbe: null,
    events,
    observedQuota: store,
    now: () => clock.t,
  });
  const handler = createRequestHandler({
    config: { gateway: { keys: [], adminKeyRef: 'env:TEST_TK_ADMIN' }, observedUsage: { enabled: true, apiKeyRef: 'env:TEST_TK_OLD', devices: [{ name: 'mac-mini', keyRef: 'env:TEST_TK_DEV' }] }, providers: [GEMINI_ALT, CLAUDE] },
    catalog: { providers: [] },
    events,
    quotaStore: { snapshot: () => ({}) },
    activatorStore: {
      snapshot: () => activator.snapshot(),
      claim: (...args) => activator.claim(...args),
      report: (...args) => activator.report(...args),
    },
  });
  const srv = await startServer(handler);
  return { srv, activator, events, url: srv.url };
}

test('gemini claim|result 端点：引导激活领取 → 回报 → 事件入账；坏请求 4xx', async () => {
  const clock = { t: 1_000_000_000 };
  const t = await setup({ clock });
  try {
    // 引导激活已武装（tick）→ 领取
    await t.activator.tick();
    clock.t += 5_000;
    let resp = await fetch(t.url + '/internal/activator/gemini/claim', { method: 'POST' });
    assert.equal(resp.status, 200);
    const claim = await resp.json();
    assert.equal(claim.due, true);
    assert.equal(claim.model, 'gemini-4-hydrogen-low');
    assert.equal(claim.task, 'activate');
    assert.match(claim.claimId, /^gm-/);

    // 重复领取：在途回合幂等
    resp = await fetch(t.url + '/internal/activator/gemini/claim', { method: 'POST' });
    assert.equal((await resp.json()).reason, 'claim in flight');

    // 回报成功 → activation 事件
    resp = await fetch(t.url + '/internal/activator/gemini/result', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ claimId: claim.claimId, ok: true, status: 0, durationMs: 2100 }),
    });
    assert.equal(resp.status, 200);
    assert.deepEqual(await resp.json(), { ok: true, accepted: true, recorded: true });
    const [event] = t.events.list({ type: 'activation', limit: 10 });
    assert.equal(event.providerId, 'gemini');
    assert.equal(event.ok, true);
    assert.equal(event.runner, 'collector-cli');
    assert.equal('maxTokens' in event, false);

    // 无 claimId → 400；坏 JSON → 400
    resp = await fetch(t.url + '/internal/activator/gemini/result', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(resp.status, 400);
    resp = await fetch(t.url + '/internal/activator/gemini/result', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'not json' });
    assert.equal(resp.status, 400);

    // 未知 claimId → 忽略（recorded:false）
    resp = await fetch(t.url + '/internal/activator/gemini/result', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ claimId: 'gm-unknown', ok: true }),
    });
    assert.deepEqual(await resp.json(), { ok: false, accepted: false, recorded: false, reason: 'unknown claim' });
    assert.equal(t.events.list({ type: 'activation', limit: 10 }).length, 1);
  } finally {
    t.srv.server.close();
  }
});

test('gemini 端点：store 未接线 501；未配置 geminiModel → due:false', async () => {
  const clock = { t: 1_000_000_000 };
  const t = await setup({ clock, withStore: false });
  try {
    const resp = await fetch(t.url + '/internal/activator/gemini/claim', { method: 'POST' });
    assert.equal(resp.status, 501);
    const resp2 = await fetch(t.url + '/internal/activator/gemini/result', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ claimId: 'gm-x' }) });
    assert.equal(resp2.status, 501);
  } finally {
    t.srv.server.close();
  }

  // 配了 store 但未配 geminiModel → 200 {due:false, reason}
  const t2 = await setup({ clock, activate: { geminiModel: null } });
  try {
    const resp = await fetch(t2.url + '/internal/activator/gemini/claim', { method: 'POST' });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.due, false);
    assert.equal(body.reason, 'activation not configured');
  } finally {
    t2.srv.server.close();
  }
});

test('gemini claim|result 端点：token 模式下采集器设备 key 可领取（gateInternal 放行）', async () => {
  // 生产形态：Mac 采集器只有设备 key，没有 admin key
  process.env.TEST_TK_ADMIN = 'tk-admin';
  process.env.TEST_TK_OLD = 'tk-old';
  process.env.TEST_TK_DEV = 'tk-device';
  const clock = { t: 1_000_000_000 };
  const t = await setupTokenAuth({ clock });
  try {
    await t.activator.tick(); // 武装引导激活
    clock.t += 5_000;
    const path = t.url + '/internal/activator/gemini-alt';
    const headers = { authorization: 'Bearer tk-device', 'content-type': 'application/json' };
    let resp = await fetch(`${path}/claim`, { method: 'POST' });
    assert.equal(resp.status, 401, '无凭据拒绝');
    for (const providerId of ['claude', 'unknown']) {
      resp = await fetch(`${t.url}/internal/activator/${providerId}/claim`, { method: 'POST', headers });
      assert.equal(resp.status, 403);
    }
    resp = await fetch(`${t.url}/internal/activator/unknown/claim`, { method: 'POST', headers: { authorization: 'Bearer tk-admin' } });
    assert.equal(resp.status, 404);
    resp = await fetch(`${path}/claim`, { method: 'POST', headers, body: JSON.stringify({ models: ['gemini-4-hydrogen-low'] }) });
    assert.equal(resp.status, 200, '设备 key 领取');
    const claim = await resp.json();
    assert.equal(claim.due, true);
    assert.equal(claim.model, 'gemini-4-hydrogen-low');
    resp = await fetch(`${path}/result`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ claimId: claim.claimId, ok: true, status: 0, durationMs: 8_000 }),
    });
    assert.equal(resp.status, 200, '设备 key 回报');
    const ev = t.events.list().find((e) => e.type === 'activation' && e.providerId === GEMINI_ALT.id);
    assert.ok(ev, '激活事件入账');
  } finally {
    t.srv.server.close();
    delete process.env.TEST_TK_ADMIN;
    delete process.env.TEST_TK_OLD;
    delete process.env.TEST_TK_DEV;
  }
});
