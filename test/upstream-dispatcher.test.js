// upstream-dispatcher.test.js — custom undici dispatcher (RC1, 2026-11-25):
// 解除全局 fetch 内置 300s headers/body 上限；符号布局跨 Node 版本不同（Node 24 两个
// 候选符号都是 Agent；Node 26 的 '.1' 是 Dispatcher1Wrapper、'.2' 才是 Agent），
// 模块逐个探测；符号未初始化/全部不可构造 → fail-open 返回 null。

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { upstreamDispatcher } from '../src/gateway/upstream-dispatcher.js';

const CANDIDATES = ['undici.globalDispatcher.2', 'undici.globalDispatcher.1'];

function makeServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
  });
}

test('contract: never throws; null or a dispatcher object', () => {
  const d = upstreamDispatcher({ onUnavailable: () => {} });
  assert.ok(d === null || (typeof d === 'object' && typeof d.dispatch === 'function'));
});

test('after first fetch: agent available and its headersTimeout is honored by fetch', { timeout: 8000 }, async () => {
  // 触发全局 dispatcher 符号惰性初始化（连接失败也算）
  await fetch('http://127.0.0.1:1/').catch(() => {});
  const d = upstreamDispatcher({ onUnavailable: () => {} });
  if (d === null) {
    assert.fail('dispatcher unavailable on this Node (symbol layout changed?) — fail-open took over');
  }
  assert.equal(typeof d.dispatch, 'function');

  // 用同一批符号构造短超时 Agent，验证 fetch 的 dispatcher 选项确实被遵守（undici 契约）
  const hanging = await makeServer(() => { /* never responds */ });
  try {
    let shortAgent = null;
    for (const key of CANDIDATES) {
      const g = globalThis[Symbol.for(key)];
      if (!g) continue;
      try {
        const cand = new g.constructor({ headersTimeout: 300, bodyTimeout: 300 });
        if (typeof cand?.dispatch === 'function') { shortAgent = cand; break; }
      } catch { /* wrapper — skip */ }
    }
    assert.ok(shortAgent, 'a constructible Agent symbol exists (module found one)');
    const t0 = Date.now();
    await assert.rejects(
      fetch(hanging.url, { method: 'POST', body: '{}', dispatcher: shortAgent }),
      (e) => e?.cause?.code === 'UND_ERR_HEADERS_TIMEOUT' || e?.cause?.name === 'HeadersTimeoutError',
    );
    const dt = Date.now() - t0;
    assert.ok(dt >= 250 && dt < 2500, `short headersTimeout honored (${dt}ms, expected ~300ms)`);
  } finally {
    hanging.server.close();
  }
});

test('production dispatcher carries real requests end-to-end', { timeout: 8000 }, async () => {
  const d = upstreamDispatcher({ onUnavailable: () => {} });
  assert.ok(d, 'dispatcher must be available after warm-up');
  const echo = await makeServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, len: body.length }));
    });
  });
  try {
    const resp = await fetch(echo.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 1 }),
      dispatcher: d,
    });
    assert.equal(resp.status, 200);
    const json = await resp.json();
    assert.equal(json.ok, true);
    assert.equal(json.len, JSON.stringify({ a: 1 }).length);
  } finally {
    echo.server.close();
  }
});
