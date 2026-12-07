// no-fallback.test.js — X-Gateway-No-Fallback 防静默跨家族降级 & x-gateway-model 响应头回归测试

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequestHandler, isNoFallbackRequest, buildChain } from '../src/gateway/router.js';
import { EventLog } from '../src/events.js';
import { CodexProviderError } from '../src/gateway/providers/codex/index.js';

function mockUpstream(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function startGateway({ catalog, events = new EventLog(100), quotaStore = { snapshot: () => ({}) }, registry } = {}) {
  const handler = createRequestHandler({
    config: { gateway: { host: '127.0.0.1', port: 0, keys: ['gw-test-key'] } },
    catalog,
    events,
    quotaStore,
    registry,
  });
  const server = http.createServer((req, res) => Promise.resolve(handler(req, res)).catch(() => res.destroy()));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, events, url: `http://127.0.0.1:${server.address().port}` };
}

function post(base, reqPath, body, headers = {}) {
  return fetch(base + reqPath, {
    method: 'POST',
    headers: {
      authorization: 'Bearer gw-test-key',
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

test('isNoFallbackRequest: parses 1 / true case-insensitively with trim; rejects others', () => {
  assert.equal(isNoFallbackRequest({ headers: { 'x-gateway-no-fallback': '1' } }), true);
  assert.equal(isNoFallbackRequest({ headers: { 'x-gateway-no-fallback': 'true' } }), true);
  assert.equal(isNoFallbackRequest({ headers: { 'x-gateway-no-fallback': '  TRUE  ' } }), true);
  assert.equal(isNoFallbackRequest({ headers: { 'x-gateway-no-fallback': ' 1 ' } }), true);
  assert.equal(isNoFallbackRequest({ headers: { 'x-gateway-no-fallback': ['0', 'True'] } }), true);

  assert.equal(isNoFallbackRequest({ headers: {} }), false);
  assert.equal(isNoFallbackRequest({ headers: { 'x-gateway-no-fallback': '0' } }), false);
  assert.equal(isNoFallbackRequest({ headers: { 'x-gateway-no-fallback': 'false' } }), false);
  assert.equal(isNoFallbackRequest({ headers: { 'x-gateway-no-fallback': '' } }), false);
  assert.equal(isNoFallbackRequest({ headers: { 'x-gateway-no-fallback': 'yes' } }), false);
  assert.equal(isNoFallbackRequest(null), false);
});

test('buildChain: noFallback=true keeps native providers and excludes fallbackModelMap rewrites', () => {
  const catalog = {
    providers: [
      { id: 'codex-a', type: 'codex', models: ['gpt-6.2-astra'] },
      { id: 'codex-b', type: 'codex', models: ['gpt-6.2-astra'] },
      { id: 'codex-alias', type: 'codex', models: ['gpt-6.2-astra', 'gpt-6-luna'], fallbackModelMap: { 'gpt-6.2-astra': 'gpt-6-luna' } },
      { id: 'glm', type: 'glm', models: ['glm-5.3'], fallbackModelMap: { 'gpt-6.2-astra': 'glm-5.3' } },
    ],
  };
  assert.deepEqual(
    buildChain(catalog, 'gpt-6.2-astra').map((p) => p.id),
    ['codex-a', 'codex-b', 'codex-alias', 'glm'],
  );
  assert.deepEqual(
    buildChain(catalog, 'gpt-6.2-astra', { noFallback: true }).map((p) => p.id),
    ['codex-a', 'codex-b'],
  );
});

test('chat/completions: X-Gateway-No-Fallback=1 blocks cross-family fallback on 502 and 429', async () => {
  let primaryStatus = 502;
  let glmHits = 0;
  const primary = await mockUpstream((req, res) => {
    res.writeHead(primaryStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `primary ${primaryStatus}` } }));
  });
  const glm = await mockUpstream((req, res) => {
    glmHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'g1', model: 'glm-5.3', choices: [{ message: { content: 'from-glm' } }] }));
  });

  const catalog = {
    providers: [
      {
        id: 'openai-primary',
        type: 'openai',
        baseUrl: `http://127.0.0.1:${primary.port}/v1/chat/completions`,
        apiKeyRef: 'env:NF_PRIMARY_KEY',
        models: ['gpt-6.2-astra'],
      },
      {
        id: 'glm-fallback',
        type: 'glm',
        baseUrl: `http://127.0.0.1:${glm.port}/v1/chat/completions`,
        apiKeyRef: 'env:NF_GLM_KEY',
        models: ['glm-5.3'],
        fallbackModelMap: { 'gpt-6.2-astra': 'glm-5.3' },
      },
    ],
  };
  const gw = await startGateway({ catalog });
  process.env.NF_PRIMARY_KEY = 'sk-p';
  process.env.NF_GLM_KEY = 'sk-g';

  try {
    // 1. 502 + X-Gateway-No-Fallback: 1 → returns 502, never touches glm
    primaryStatus = 502;
    const r502 = await post(
      gw.url,
      '/v1/chat/completions',
      { model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'review' }] },
      { 'X-Gateway-No-Fallback': '1' },
    );
    assert.equal(r502.status, 502);
    assert.equal(glmHits, 0, 'glm must not be called when X-Gateway-No-Fallback: 1');
    const j502 = await r502.json();
    assert.equal(j502.error.attempts.length, 1);
    assert.equal(j502.error.attempts[0].providerId, 'openai-primary');

    // 2. 429 + X-Gateway-No-Fallback: " TRUE " → returns 429 + Retry-After, never touches glm
    primaryStatus = 429;
    const r429 = await post(
      gw.url,
      '/v1/chat/completions',
      { model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'review' }] },
      { 'x-gateway-no-fallback': ' TRUE ' },
    );
    assert.equal(r429.status, 429);
    assert.ok(r429.headers.get('retry-after'), '429 includes retry-after');
    assert.equal(glmHits, 0, 'glm must not be called when x-gateway-no-fallback: true');
    assert.equal(gw.events.list({ type: 'fallback' }).length, 0);

    // 3. Without header → existing fallback behavior preserved + headers report actual provider & model
    primaryStatus = 502;
    const rFallback = await post(
      gw.url,
      '/v1/chat/completions',
      { model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'normal' }] },
    );
    assert.equal(rFallback.status, 200);
    assert.equal(glmHits, 1);
    assert.equal(rFallback.headers.get('x-gateway-provider'), 'glm-fallback');
    assert.equal(rFallback.headers.get('x-gateway-model'), 'glm-5.3');
    const jFallback = await rFallback.json();
    assert.equal(jFallback.choices[0].message.content, 'from-glm');
    assert.equal(gw.events.list({ type: 'fallback' }).length, 1);
  } finally {
    delete process.env.NF_PRIMARY_KEY;
    delete process.env.NF_GLM_KEY;
    gw.server.close();
    primary.server.close();
    glm.server.close();
  }
});

test('chat/completions: X-Gateway-No-Fallback=1 with unhealthy/quota-exhausted codex never falls back to glm', async () => {
  let glmHits = 0;
  const glm = await mockUpstream((req, res) => {
    glmHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'g', model: 'glm-5.3', choices: [{ message: { content: 'glm' } }] }));
  });
  let codexHealthy = false;
  let codexErr = null;
  const codexRuntime = {
    healthy: () => codexHealthy,
    status: () => ({ id: 'codex', reason: 'token expired' }),
    chatCompletions: async (body) => {
      if (codexErr) throw codexErr;
      if (body.stream) {
        return (async function* () {
          yield 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n';
          yield 'data: [DONE]\n\n';
        })();
      }
      return { id: 'c1', model: body.model, choices: [{ message: { content: 'from-codex' } }] };
    },
  };
  const catalog = {
    providers: [
      { id: 'codex', type: 'codex', models: ['gpt-6.2-astra'] },
      {
        id: 'glm',
        type: 'glm',
        baseUrl: `http://127.0.0.1:${glm.port}/v1/chat/completions`,
        apiKeyRef: 'env:NF_GLM_KEY',
        models: ['glm-5.3'],
        fallbackModelMap: { 'gpt-6.2-astra': 'glm-5.3' },
      },
    ],
  };
  // Even when codex quota is 100% exhausted (demoted), glm must remain excluded under no-fallback.
  const quotaStore = {
    snapshot: () => ({
      codex: { ok: true, stale: false, tiers: { fiveHour: { usedPercent: 100 } } },
    }),
  };
  const gw = await startGateway({
    catalog,
    quotaStore,
    registry: { get: (id) => (id === 'codex' ? codexRuntime : null), snapshot: () => ({}) },
  });
  process.env.NF_GLM_KEY = 'sk-g';

  try {
    // 1. Codex unhealthy + no-fallback → 502, glm never called
    const rUnhealthy = await post(
      gw.url,
      '/v1/chat/completions',
      { model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'hi' }] },
      { 'X-Gateway-No-Fallback': '1' },
    );
    assert.equal(rUnhealthy.status, 502);
    assert.equal(glmHits, 0);

    // 2. Codex healthy but 502 upstream + no-fallback → 502, glm never called
    codexHealthy = true;
    codexErr = new CodexProviderError('backend 502', { kind: 'upstream', status: 502 });
    const r502 = await post(
      gw.url,
      '/v1/chat/completions',
      { model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'hi' }] },
      { 'X-Gateway-No-Fallback': '1' },
    );
    assert.equal(r502.status, 502);
    assert.equal(glmHits, 0);

    // 3. Codex succeeds (non-streaming & SSE) → carries x-gateway-provider & x-gateway-model
    codexErr = null;
    const rJson = await post(
      gw.url,
      '/v1/chat/completions',
      { model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'hi' }], stream: false },
      { 'X-Gateway-No-Fallback': '1' },
    );
    assert.equal(rJson.status, 200);
    assert.equal(rJson.headers.get('x-gateway-provider'), 'codex');
    assert.equal(rJson.headers.get('x-gateway-model'), 'gpt-6.2-astra');

    const rSse = await post(
      gw.url,
      '/v1/chat/completions',
      { model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'hi' }], stream: true },
      { 'X-Gateway-No-Fallback': '1' },
    );
    assert.equal(rSse.status, 200);
    assert.equal(rSse.headers.get('x-gateway-provider'), 'codex');
    assert.equal(rSse.headers.get('x-gateway-model'), 'gpt-6.2-astra');
    assert.ok((await rSse.text()).includes('[DONE]'));
    assert.equal(glmHits, 0);
  } finally {
    delete process.env.NF_GLM_KEY;
    gw.server.close();
    glm.server.close();
  }
});

test('chat/completions SSE: carries x-gateway-provider and x-gateway-model for both native and fallback', async () => {
  let primaryStatus = 200;
  const primary = await mockUpstream((req, res) => {
    if (primaryStatus !== 200) {
      res.writeHead(primaryStatus, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"p"}}]}\n\ndata: [DONE]\n\n');
  });
  const glm = await mockUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"g"}}]}\n\ndata: [DONE]\n\n');
  });
  const catalog = {
    providers: [
      {
        id: 'openai-primary',
        type: 'openai',
        baseUrl: `http://127.0.0.1:${primary.port}/v1/chat/completions`,
        apiKeyRef: 'env:NF_PRIMARY_KEY',
        models: ['gpt-6.2-astra'],
      },
      {
        id: 'glm-fallback',
        type: 'glm',
        baseUrl: `http://127.0.0.1:${glm.port}/v1/chat/completions`,
        apiKeyRef: 'env:NF_GLM_KEY',
        models: ['glm-5.3'],
        fallbackModelMap: { 'gpt-6.2-astra': 'glm-5.3' },
      },
    ],
  };
  const gw = await startGateway({ catalog });
  process.env.NF_PRIMARY_KEY = 'sk-p';
  process.env.NF_GLM_KEY = 'sk-g';

  try {
    // Native SSE
    const rNative = await post(gw.url, '/v1/chat/completions', {
      model: 'gpt-6.2-astra', stream: true, messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(rNative.status, 200);
    assert.equal(rNative.headers.get('x-gateway-provider'), 'openai-primary');
    assert.equal(rNative.headers.get('x-gateway-model'), 'gpt-6.2-astra');
    await rNative.text();

    // Cross-family fallback SSE (no header) → reports actual fallback provider & model
    primaryStatus = 502;
    const rFallback = await post(gw.url, '/v1/chat/completions', {
      model: 'gpt-6.2-astra', stream: true, messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(rFallback.status, 200);
    assert.equal(rFallback.headers.get('x-gateway-provider'), 'glm-fallback');
    assert.equal(rFallback.headers.get('x-gateway-model'), 'glm-5.3');
    await rFallback.text();
  } finally {
    delete process.env.NF_PRIMARY_KEY;
    delete process.env.NF_GLM_KEY;
    gw.server.close();
    primary.server.close();
    glm.server.close();
  }
});

test('responses: X-Gateway-No-Fallback=1 returns upstream 502/429 and SSE/JSON carry x-gateway-provider & x-gateway-model', async () => {
  let mode = 'ok';
  let glmHits = 0;
  const glm = await mockUpstream((req, res) => {
    glmHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const codexRuntime = {
    healthy: () => true,
    status: () => ({ id: 'codex-main' }),
    responses: async (body) => {
      if (mode === '502') return new Response('bad gateway', { status: 502 });
      if (mode === '429') return new Response('rate limited', { status: 429 });
      if (body.stream) {
        return new Response(
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[]}}\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return new Response(JSON.stringify({ id: 'r1', status: 'completed', output: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
  const catalog = {
    providers: [
      { id: 'codex-main', type: 'codex', models: ['gpt-6.2-astra'] },
      {
        id: 'glm-fallback',
        type: 'glm',
        baseUrl: `http://127.0.0.1:${glm.port}/v1/chat/completions`,
        apiKeyRef: 'env:NF_GLM_KEY',
        models: ['glm-5.3'],
        fallbackModelMap: { 'gpt-6.2-astra': 'glm-5.3' },
      },
    ],
  };
  const gw = await startGateway({
    catalog,
    registry: { get: (id) => (id === 'codex-main' ? codexRuntime : null), snapshot: () => ({}) },
  });
  process.env.NF_GLM_KEY = 'sk-g';

  try {
    // 1. Non-streaming responses → carries x-gateway-provider & x-gateway-model
    mode = 'ok';
    const rJson = await post(
      gw.url,
      '/v1/responses',
      { model: 'gpt-6.2-astra', input: 'hello', stream: false },
      { 'X-Gateway-No-Fallback': '1' },
    );
    assert.equal(rJson.status, 200);
    assert.equal(rJson.headers.get('x-gateway-provider'), 'codex-main');
    assert.equal(rJson.headers.get('x-gateway-model'), 'gpt-6.2-astra');
    assert.equal((await rJson.json()).id, 'r1');

    // 2. SSE responses → carries x-gateway-provider & x-gateway-model
    const rSse = await post(
      gw.url,
      '/v1/responses',
      { model: 'gpt-6.2-astra', input: 'hello', stream: true },
      { 'X-Gateway-No-Fallback': '1' },
    );
    assert.equal(rSse.status, 200);
    assert.equal(rSse.headers.get('x-gateway-provider'), 'codex-main');
    assert.equal(rSse.headers.get('x-gateway-model'), 'gpt-6.2-astra');
    assert.ok((await rSse.text()).includes('response.completed'));

    // 3. 502 with X-Gateway-No-Fallback: 1 → returns 502, glm untouched
    mode = '502';
    const r502 = await post(
      gw.url,
      '/v1/responses',
      { model: 'gpt-6.2-astra', input: 'hello' },
      { 'X-Gateway-No-Fallback': '1' },
    );
    assert.equal(r502.status, 502);
    assert.equal(glmHits, 0);

    // 4. 429 with X-Gateway-No-Fallback: 1 → returns 429 + Retry-After, glm untouched
    mode = '429';
    const r429 = await post(
      gw.url,
      '/v1/responses',
      { model: 'gpt-6.2-astra', input: 'hello' },
      { 'X-Gateway-No-Fallback': '1' },
    );
    assert.equal(r429.status, 429);
    assert.ok(r429.headers.get('retry-after'), '429 includes retry-after');
    assert.equal(glmHits, 0);
  } finally {
    delete process.env.NF_GLM_KEY;
    gw.server.close();
    glm.server.close();
  }
});

test('chat/completions: X-Gateway-No-Fallback=1 allows same-model native backup but still blocks cross-family fallback', async () => {
  let glmHits = 0;
  const nativePrimary = await mockUpstream((req, res) => {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end('{"error":"primary down"}');
  });
  const nativeBackup = await mockUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'b1', model: 'gpt-6.2-astra', choices: [{ message: { content: 'from-native-backup' } }] }));
  });
  const glm = await mockUpstream((req, res) => {
    glmHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'g1', model: 'glm-5.3', choices: [{ message: { content: 'from-glm' } }] }));
  });
  const catalog = {
    providers: [
      {
        id: 'native-primary',
        type: 'openai',
        baseUrl: `http://127.0.0.1:${nativePrimary.port}/v1/chat/completions`,
        apiKeyRef: 'env:NF_PRIMARY_KEY',
        models: ['gpt-6.2-astra'],
      },
      {
        id: 'native-backup',
        type: 'openai',
        baseUrl: `http://127.0.0.1:${nativeBackup.port}/v1/chat/completions`,
        apiKeyRef: 'env:NF_BACKUP_KEY',
        models: ['gpt-6.2-astra'],
      },
      {
        id: 'glm-fallback',
        type: 'glm',
        baseUrl: `http://127.0.0.1:${glm.port}/v1/chat/completions`,
        apiKeyRef: 'env:NF_GLM_KEY',
        models: ['glm-5.3'],
        fallbackModelMap: { 'gpt-6.2-astra': 'glm-5.3' },
      },
    ],
  };
  const gw = await startGateway({ catalog });
  process.env.NF_PRIMARY_KEY = 'sk-p';
  process.env.NF_BACKUP_KEY = 'sk-b';
  process.env.NF_GLM_KEY = 'sk-g';

  try {
    const resp = await post(
      gw.url,
      '/v1/chat/completions',
      { model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'review' }] },
      { 'X-Gateway-No-Fallback': '1' },
    );
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get('x-gateway-provider'), 'native-backup');
    assert.equal(resp.headers.get('x-gateway-model'), 'gpt-6.2-astra');
    assert.equal(glmHits, 0);
  } finally {
    delete process.env.NF_PRIMARY_KEY;
    delete process.env.NF_BACKUP_KEY;
    delete process.env.NF_GLM_KEY;
    gw.server.close();
    nativePrimary.server.close();
    nativeBackup.server.close();
    glm.server.close();
  }
});
