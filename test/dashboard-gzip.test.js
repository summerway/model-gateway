// dashboard-gzip.test.js — 看板响应 gzip（docs/plan/2026-12-01-dashboard-load-perf.md P2-1）契约：
// 只压 /、/dashboard/assets/*、/internal/*（≥1KB），带 Vary；q=0 不压；/v1 与 Admin API 不压且不受影响。
// 用原始 http.request（不自动解码）断言响应头。

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { createRequestHandler } from '../src/gateway/router.js';
import { validateConfig } from '../src/config.js';
import { UsageLog } from '../src/monitor/store.js';
import { acceptsGzip } from '../src/http.js';

process.env.MG_GZ_ADMIN = 'synthetic-admin-gz';
process.env.MG_GZ_KEY = 'synthetic-gateway-gz';

async function serve(t) {
  const config = validateConfig({
    gateway: { adminKeyRef: 'env:MG_GZ_ADMIN', keys: [{ key: 'env:MG_GZ_KEY', app: 'cli' }] },
    dashboard: { public: true },
    providers: [{ id: 'codex', driver: 'codex', models: ['gpt-6-sol'] }],
    jobs: { activate: { enabled: false } },
  });
  const usageLog = new UsageLog({ file: null, dbFile: null });
  for (let i = 0; i < 40; i++) usageLog.record({ ts: new Date(Date.now() - i * 1000).toISOString(), model: 'gpt-6-sol', providerId: 'codex', client: 'cli', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, reported: true });
  const server = http.createServer(createRequestHandler({ config, catalog: { providers: config.providers }, usageLog, monitorCacheTtlMs: 60_000 }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); usageLog.close(); });
  return (path, headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

test('acceptsGzip: 显式 gzip 且 q≠0 才算接受', () => {
  const r = (v) => ({ headers: { 'accept-encoding': v } });
  assert.equal(acceptsGzip(r('gzip, deflate, br')), true);
  assert.equal(acceptsGzip(r('br;q=1.0, gzip;q=0.5')), true);
  assert.equal(acceptsGzip(r('gzip;q=0')), false);
  assert.equal(acceptsGzip(r('identity')), false);
  assert.equal(acceptsGzip(r('*')), false);
  assert.equal(acceptsGzip({ headers: {} }), false);
  assert.equal(acceptsGzip(undefined), false);
});

test('/internal/* 与控制台页面按 Accept-Encoding 压缩，缓存命中同样压缩且结果一致', async (t) => {
  const get = await serve(t);
  for (const path of ['/internal/usage?range=today', '/internal/usage?range=today', '/']) {
    const gz = await get(path, { 'accept-encoding': 'gzip' });
    assert.equal(gz.status, 200, path);
    assert.equal(gz.headers['content-encoding'], 'gzip', path);
    assert.equal(gz.headers.vary, 'Accept-Encoding', path);
    assert.equal(Number(gz.headers['content-length']), gz.body.length, path);
    const plain = await get(path);
    assert.equal(plain.headers['content-encoding'], undefined, path);
    assert.equal(plain.headers.vary, 'Accept-Encoding', path);
    assert.equal(gunzipSync(gz.body).toString(), plain.body.toString(), path);
  }
  const q0 = await get('/internal/usage?range=today', { 'accept-encoding': 'gzip;q=0' });
  assert.equal(q0.headers['content-encoding'], undefined);
  const asset = await get('/dashboard/assets/topology.js', { 'accept-encoding': 'gzip' });
  assert.equal(asset.headers['content-encoding'], 'gzip');
  const notModified = await get('/dashboard/assets/topology.js', { 'if-none-match': asset.headers.etag });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.vary, 'Accept-Encoding');
  assert.match(asset.headers.etag, /^W\//); // 两种编码共用弱 ETag
  assert.equal((await get('/dashboard/assets/topology.js', { 'if-none-match': asset.headers.etag.slice(2) })).status, 304); // 旧的强 ETag 也认
  const png = await get('/dashboard/assets/topology/gateway.png', { 'accept-encoding': 'gzip' });
  assert.equal(png.status, 200);
  assert.equal(png.headers['content-encoding'], undefined); // 已压缩格式不再 gzip
});

test('/v1 与 Admin API 不压缩；Admin 内调 monitor 路由在 gzip 请求下仍返回 JSON', async (t) => {
  const get = await serve(t);
  const models = await get('/v1/models', { 'accept-encoding': 'gzip', authorization: 'Bearer synthetic-gateway-gz' });
  assert.equal(models.status, 200);
  assert.equal(models.headers['content-encoding'], undefined);
  const traversal = await get('/internal/../v1/models', { 'accept-encoding': 'gzip', authorization: 'Bearer synthetic-gateway-gz' });
  assert.equal(traversal.headers['content-encoding'], undefined); // 按归一化路径判定，与 router 同口径
  const admin = await get('/admin/v1/usage?range=today', { 'accept-encoding': 'gzip', authorization: 'Bearer synthetic-admin-gz' });
  assert.equal(admin.status, 200, admin.body.toString());
  assert.equal(admin.headers['content-encoding'], undefined);
  assert.ok(JSON.parse(admin.body.toString()));
});
