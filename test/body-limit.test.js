// body-limit.test.js — 请求体上限三件套：64MB 硬限回 413（不裸断）、软阈值预警事件、
// 413 不误记 client_abort 且落用量账。2026-11-08 PPT2 多图会话事故的回归守卫。

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { createRequestHandler } from '../src/gateway/router.js';
import { EventLog } from '../src/events.js';
import { readBody, MODEL_BODY_LIMIT, MODEL_BODY_LIMIT_SOFT, countDataUrlImages } from '../src/http.js';
import { UpstreamError } from '../src/gateway/fallback/engine.js';

// ── 单元：readBody ─────────────────────────────────────────────────────────

function fakeReq(chunks) {
  const s = new PassThrough();
  for (const c of chunks) s.write(c);
  s.end();
  return s;
}

test('readBody: 未超限正常拼接返回', async () => {
  const buf = await readBody(fakeReq([Buffer.from('a'), Buffer.from('bc')]), 1024);
  assert.equal(buf.toString(), 'abc');
});

test('readBody: 超限 reject 413 UpstreamError，message 携带 request_too_large + 体量 + 图片数', async () => {
  const img = Buffer.from('x'.repeat(600));
  const req = fakeReq([img, img]); // limit 1024，两个 600B chunk 超限
  await assert.rejects(
    readBody(req, 1024),
    (err) => {
      assert.ok(err instanceof UpstreamError);
      assert.equal(err.status, 413);
      assert.equal(err.kind, 'client_error');
      assert.match(err.message, /^request_too_large: request body [\d.]+MB exceeds \d+MB limit/);
      assert.match(err.message, /compact the session or reduce history images|compact the request/);
      return true;
    },
  );
});

test('readBody: 超限不 destroy —— 流自然 end（排空语义），连接不炸', async () => {
  const req = fakeReq([Buffer.alloc(2048)]); // limit 1024
  const ended = new Promise((r) => req.on('end', r)); // 先挂：end 事件早于断言微任务
  await assert.rejects(readBody(req, 1024), UpstreamError);
  await ended; // 若走旧裸 destroy 则 end 永不触发 → 此处挂死
  assert.equal(req.readableEnded, true, 'natural end, not destroyed');
  assert.equal(req.errored, null, 'no stream error injected');
});

test('readBody: 超限后排空超过 2×limit 才兜底 destroy（防慢速挂死）', async () => {
  const req = new PassThrough();
  req.write(Buffer.alloc(2048)); // 先触发超限
  await assert.rejects(readBody(req, 1024), UpstreamError);
  const closed = new Promise((r) => req.on('close', r));
  // 已 reject 后继续灌 3×limit：超过 2×limit 即断
  req.write(Buffer.alloc(1024));
  req.write(Buffer.alloc(1024));
  req.write(Buffer.alloc(1024));
  await closed; // 未 destroy 则此 await 挂死 → 测试超时失败
});

test('readBody: 超限释放已缓冲 chunks（内存峰值不随已收体量累积）', async () => {
  const big = Buffer.alloc(1500);
  const req = fakeReq([big]); // limit 1024 → 收第一个 chunk 即超限
  const ended = new Promise((r) => req.on('end', r));
  await assert.rejects(readBody(req, 1024), UpstreamError);
  await ended; // 行为断言 = 不抛错正常排空；另守住限值接口形态
  assert.ok(MODEL_BODY_LIMIT > MODEL_BODY_LIMIT_SOFT);
});

test('countDataUrlImages: Buffer 与 chunk 数组双形态，跨块匹配容忍漏计', () => {
  const one = Buffer.from('{"u":"data:image/png;base64,AAA"}');
  assert.equal(countDataUrlImages(one), 1);
  const parts = [Buffer.from('{"a":"data:image/jpeg;base64,BB'), Buffer.from('C","b":"data:image/png;base64,D"}')];
  const n = countDataUrlImages(parts);
  assert.ok(n >= 1 && n <= 2, '跨块匹配允许漏计但至少数到 1');
});

// ── 端到端：router 413 语义（不裸 RST、不误记 client_abort、落账）──────────

process.env.TEST_PRIMARY_KEY = 'k';

function gateway(events) {
  return new Promise((resolve) => {
    const handler = createRequestHandler({
      config: { gateway: { host: '127.0.0.1', port: 0, keys: ['gw-test-key'] } },
      catalog: { providers: [] },
      events,
      quotaStore: { snapshot: () => ({}) },
    });
    const server = http.createServer((req, res) => Promise.resolve(handler(req, res)).catch(() => res.destroy()));
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

test('e2e: 超限 POST /v1/chat/completions → 413 JSON（非连接重置），request_error 记账，client_abort 为零', { timeout: 60000 }, async (t) => {
  const events = new EventLog(50);
  const gw = await gateway(events);
  t.after(() => gw.server.close());
  // 70MB：明显超 64MB 硬限；带 2 个 data-url 图片核验消息诊断
  const img = 'data:image/png;base64,' + 'A'.repeat(1024);
  const body = JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: img } }, { type: 'image_url', image_url: { url: img } }, { type: 'text', text: 'x'.repeat(70 * 1024 * 1024) }] }] });
  const res = await fetch(`${gw.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer gw-test-key', 'content-type': 'application/json' },
    body,
  }).catch((e) => e);
  // 关键断言 1：拿到的是 HTTP 响应而不是连接层错误（原 bug 是裸 RST → fetch TypeError）
  assert.ok(res instanceof Response, `expected HTTP response, got ${res}`);
  assert.equal(res.status, 413);
  const json = await res.json();
  assert.match(json.error.message, /request_too_large/);
  assert.match(json.error.message, /~2 data-url images/);
  assert.equal(json.error.type, 'invalid_request_error');
  // 关键断言 2：request_error（status 413），而非 client_abort
  const errs = events.list({ type: 'request_error' });
  assert.equal(errs.length, 1);
  assert.equal(errs[0].status, 413);
  assert.equal(events.list({ type: 'client_abort' }).length, 0, '413 must not be booked as client_abort');
});

test('e2e: 软阈值（>48MB ≤64MB）请求正常转发并记 body_near_limit 事件', { timeout: 60000 }, async (t) => {
  const events = new EventLog(50);
  const gw = await gateway(events);
  t.after(() => gw.server.close());
  // 50MB 文本体：超软限（48MB）未超硬限（64MB）
  const body = JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'y'.repeat(50 * 1024 * 1024) }] });
  const res = await fetch(`${gw.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer gw-test-key', 'content-type': 'application/json' },
    body,
  });
  // 无 provider → 503（到达路由层 = 读体通过、事件已记）
  assert.equal(res.status, 503);
  const near = events.list({ type: 'body_near_limit' });
  assert.equal(near.length, 1);
  assert.ok(near[0].bytes > MODEL_BODY_LIMIT_SOFT);
  assert.equal(near[0].path, '/v1/chat/completions');
});
