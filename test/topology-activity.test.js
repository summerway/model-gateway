import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTopologyActivity, createMonitorRoutes } from '../src/monitor/internal-routes.js';
import { UsageLog } from '../src/monitor/store.js';

const today = '2026-12-06';
const nowMs = new Date(2026, 11, 6, 12).getTime();
const keysPath = '/internal/keys';
const dailyPath = '/internal/usage/daily?groupBy=day,model';
const activityPath = '/internal/usage/topology-activity';

async function get(route, path, remoteAddress = '127.0.0.1') {
  const url = new URL(path, 'http://localhost');
  const req = { method: 'GET', headers: {}, socket: { remoteAddress } };
  const response = { req, writeHead(status, headers) { this.status = status; this.headers = headers; }, end(body) { this.data = JSON.parse(body); } };
  await route(req, response, url, url.pathname);
  return response;
}

test('topology activity distinguishes joint edges with identical marginals', () => {
  const sourceA = { client: 'A', device: 'nas', kind: 'observed' };
  const sourceB = { client: 'B', device: 'mac', kind: 'served' };
  const row = (source, providerId) => ({ ...source, providerId, day: today, records: 1, usage: { input: 10 } });
  const edgesOf = (rows) => buildTopologyActivity(rows).edges.map(({ client, device, kind, providerId }) => [client, device, kind, providerId]);
  assert.deepEqual(edgesOf([row(sourceA, 'P'), row(sourceB, 'Q')]), [
    ['A', 'nas', 'observed', 'P'], ['B', 'mac', 'served', 'Q'],
  ]);
  assert.deepEqual(edgesOf([row(sourceA, 'Q'), row(sourceB, 'P')]), [
    ['A', 'nas', 'observed', 'Q'], ['B', 'mac', 'served', 'P'],
  ]);
});

test('topology activity slices inclusive local days and counts either tokens or requests', () => {
  const base = { day: today, client: 'claude-sub-sync', providerId: 'P', records: 1 };
  const rows = [
    { ...base, model: 'token-only', usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } },
    { ...base, model: 'error-only', requests: 0, usage: { input: 0 } },
    { ...base, model: 'request-only', day: '2026-12-04', requests: 2 },
    { ...base, model: 'token-only', day: '2026-12-04', usage: { output: 3 } },
    { ...base, model: '<synthetic>', requests: 1 },
    { ...base, model: 'not-displayable', requests: 1 },
    { ...base, model: 'old', day: '2026-12-01', providerId: 'Q', requests: 1 },
    { ...base, model: 'future', day: '2026-12-07', requests: 1 },
    { ...base, model: 'no-provider', providerId: null, requests: 1 },
  ];
  const modelOk = (model) => model !== 'not-displayable';
  const recent = buildTopologyActivity(rows, { windowDays: 3, from: '2026-12-04', to: today, modelOk });
  assert.deepEqual(recent, {
    windowDays: 3, from: '2026-12-04', to: today,
    edges: [{ client: 'claude-code', device: null, kind: 'served', providerId: 'P', requests: 4, tokens: 13, records: 5, lastActiveDay: today }],
    modelsByProvider: { P: [
      { model: 'token-only', requests: 0, tokens: 13, records: 2, lastActiveDay: today },
      { model: 'request-only', requests: 2, tokens: 0, records: 1, lastActiveDay: '2026-12-04' },
    ] },
  });
  const week = buildTopologyActivity(rows, { windowDays: 7, from: '2026-11-30', to: today, modelOk });
  assert.equal(week.edges.length, 2);
  assert.deepEqual(week.edges[1], { client: 'claude-code', device: null, kind: 'served', providerId: 'Q', requests: 1, tokens: 0, records: 1, lastActiveDay: '2026-12-01' });
  assert.deepEqual(week.modelsByProvider.Q, [{ model: 'old', requests: 1, tokens: 0, records: 1, lastActiveDay: '2026-12-01' }]);
});

for (const [order, days] of [[[keysPath, dailyPath], 3], [[dailyPath, keysPath], 7]]) {
  test(`topology activity shares one cold daily SQLite scan, starting with ${order[0]}`, async (t) => {
    t.mock.method(Date, 'now', () => nowMs);
    const usageLog = new UsageLog({ file: null, dbFile: null });
    t.after(() => usageLog.close());
    usageLog.record({ client: 'agent', providerId: 'P', model: 'model-a', reported: true, usage: { input: 10 } });
    const queryDaily = t.mock.method(usageLog, 'queryDaily');
    const route = createMonitorRoutes({ config: {}, catalog: { providers: [] }, keyStates: [], keyApps: () => [], usageLog, cacheTtlMs: 15_000 });

    for (const path of order) {
      const response = await get(route, path);
      assert.equal(response.status, 200);
      if (path === keysPath) {
        assert.equal(response.data.topologyActivity.windowDays, 3);
        assert.equal(response.data.topologyActivity.edges[0].tokens, 10);
      } else {
        assert.equal(response.data.rows[0].tokens, 10);
      }
    }
    const activity = await get(route, `${activityPath}?days=${days}`);
    assert.equal(activity.status, 200);
    assert.equal(activity.data.windowDays, days);
    assert.equal(activity.data.edges[0].tokens, 10);
    assert.equal(activity.headers['cache-control'], 'no-store');
    assert.equal(queryDaily.mock.callCount(), 1);
  });
}

test('topology activity enforces the internal gate and supported windows', async (t) => {
  t.mock.method(Date, 'now', () => nowMs);
  const route = createMonitorRoutes({ config: {}, catalog: { providers: [] }, keyStates: [], keyApps: () => [] });
  const defaultResponse = await get(route, activityPath);
  assert.equal(defaultResponse.status, 200);
  assert.deepEqual(defaultResponse.data, { windowDays: 3, from: '2026-12-04', to: today, edges: [], modelsByProvider: {} });
  const oneDay = await get(route, `${activityPath}?days=1`);
  assert.equal(oneDay.status, 200);
  assert.equal(oneDay.data.from, today);
  assert.equal(oneDay.data.windowDays, 1);
  const invalid = await get(route, `${activityPath}?days=99`);
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.data, { error: 'days 仅支持 1/3/7' });
  assert.equal((await get(route, activityPath, '203.0.113.1')).status, 403);
});
