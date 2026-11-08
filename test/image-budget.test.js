// image-budget.test.js — F7 v1.2 转发侧图片字节预算：纯函数单测 + proxy 集成。
// 单测：计量口径（data:URL 计 / 远程 URL 不计）、消费判定、最老优先淘汰、
//       copy-on-write、预算关闭/未超短路与 evicted=0 事实上报。
// 集成：超预算请求到 upstream 时已消费图变占位、未消费图保像素、事件落账。

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequestHandler } from '../src/gateway/router.js';
import { enforceImageByteBudget, HISTORY_IMAGE_PLACEHOLDER } from '../src/gateway/vision-routing.js';
import { EventLog } from '../src/events.js';

const PLACEHOLDER = { type: 'text', text: HISTORY_IMAGE_PLACEHOLDER };
const img = (n) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(n)}` } });
const remoteImg = () => ({ type: 'image_url', image_url: { url: 'https://example.com/cat.png' } });

// ── 纯函数单测 ───────────────────────────────────────────────────────────────

test('enforceImageByteBudget: 未超预算 → budget=null，body 原引用（copy-on-write）', () => {
  const body = {
    model: 'glm-5.3-flash',
    messages: [
      { role: 'user', content: [img(100)] },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'next' },
    ],
  };
  const { body: out, budget } = enforceImageByteBudget(body, 1024);
  assert.equal(budget, null);
  assert.equal(out, body, '未超预算：原引用返回，零复制');
});

test('enforceImageByteBudget: 预算关闭（0/负数/非数）→ 短路 null', () => {
  const body = { model: 'm', messages: [{ role: 'user', content: [img(999999)] }] };
  for (const off of [0, -1, NaN, undefined]) {
    const r = enforceImageByteBudget(body, off);
    assert.equal(r.budget, null);
    assert.equal(r.body, body);
  }
});

test('enforceImageByteBudget: 超预算 → 已消费图最老优先占位，新图保像素，copy-on-write', () => {
  const m0 = { role: 'user', content: [{ type: 'text', text: '图1' }, img(600)] };
  const m2 = { role: 'user', content: [img(500)] };
  const body = {
    model: 'glm-5.3-flash',
    messages: [
      m0,
      { role: 'assistant', content: '看过图1' },
      m2,
      { role: 'assistant', content: '看过图2' },
      { role: 'user', content: [img(400)] },
    ],
  };
  // total = 622+522+422 = 1566；预算 1100 → 淘汰最老已消费图(622)后 944 即回到预算内
  const { body: out, budget } = enforceImageByteBudget(body, 1100);
  assert.equal(budget.evicted, 1);
  assert.equal(budget.keptImages, 2);
  assert.equal(budget.beforeBytes, 1566);
  assert.equal(budget.afterBytes, 944);
  assert.deepEqual(out.messages[0].content, [{ type: 'text', text: '图1' }, PLACEHOLDER], '最老已消费图被占位');
  assert.deepEqual(out.messages[2].content, [img(500)], '较新已消费图保留（无需淘汰）');
  assert.deepEqual(out.messages[4].content, [img(400)], '未消费图（新区）保像素');
  assert.equal(out.messages[1].content, '看过图1', '无图 message 原引用');
  assert.equal(out.messages[2], body.messages[2], '未变 message 原引用');
  assert.notEqual(out, body, 'body 复制（有淘汰发生）');
});

test('enforceImageByteBudget: 预算需淘汰多张 → 最老优先逐张直到回到预算内', () => {
  const body = {
    model: 'm',
    messages: [
      { role: 'user', content: [img(600)] },
      { role: 'assistant', content: 'a' },
      { role: 'user', content: [img(500)] },
      { role: 'assistant', content: 'b' },
      { role: 'user', content: [img(400)] }, // 未消费
    ],
  };
  // total 1566，预算 422：须淘汰 622+522 两张，保未消费的 422
  const { body: out, budget } = enforceImageByteBudget(body, 422);
  assert.equal(budget.evicted, 2);
  assert.equal(budget.keptImages, 1);
  assert.equal(budget.afterBytes, 422);
  assert.deepEqual(out.messages[0].content, [PLACEHOLDER]);
  assert.deepEqual(out.messages[2].content, [PLACEHOLDER]);
  assert.deepEqual(out.messages[4].content, [img(400)], '未消费图永远保像素');
});

test('enforceImageByteBudget: 只有未消费图超预算 → evicted=0，body 原引用（照常转发+记事件）', () => {
  const body = {
    model: 'm',
    messages: [
      { role: 'user', content: [img(500), img(500)] }, // 无 assistant 应答在前 = 全部未消费
    ],
  };
  const { body: out, budget } = enforceImageByteBudget(body, 100);
  assert.equal(budget.evicted, 0, '无可安全淘汰图');
  assert.equal(budget.keptImages, 2);
  assert.equal(budget.beforeBytes, 1044);
  assert.equal(budget.afterBytes, 1044);
  assert.equal(out, body, 'body 不改写');
});

test('enforceImageByteBudget: uncertain 工具循环 → 有 assistant 应答在后的老轮次图淘汰（含 tool_calls 轮），循环新素材保像素', () => {
  const body = {
    model: 'm',
    messages: [
      { role: 'user', content: [img(600)] }, // 后面有 assistant 应答 → 已消费
      { role: 'assistant', content: '分析过' },
      { role: 'user', content: [img(500)] },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'look', arguments: '{}' } }] },
      { role: 'tool', content: [img(400)] }, // 工具循环中的新素材：之后无 assistant → 未消费
    ],
  };
  // total 1566，预算 500 → 淘汰 622+522（idx2 图后虽有 tool_calls 轮 assistant，
  // 模型生成该轮时已看过图 = 已消费），保工具循环新素材 422
  const { body: out, budget } = enforceImageByteBudget(body, 500);
  assert.equal(budget.evicted, 2);
  assert.deepEqual(out.messages[0].content, [PLACEHOLDER]);
  assert.deepEqual(out.messages[2].content, [PLACEHOLDER], 'tool_calls 轮之前的图已消费 → 淘汰');
  assert.deepEqual(out.messages[4].content, [img(400)], '工具结果图未消费 → 保像素');
});

test('enforceImageByteBudget: 远程 http(s) URL 图不计字节、不被淘汰', () => {
  const body = {
    model: 'm',
    messages: [
      { role: 'user', content: [remoteImg()] },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'next' },
    ],
  };
  const { body: out, budget } = enforceImageByteBudget(body, 10);
  assert.equal(budget, null, '远程 URL 无本地字节：未超预算');
  assert.equal(out, body);
});

test('enforceImageByteBudget: 无 messages 数组 → null 短路', () => {
  const { budget } = enforceImageByteBudget({ model: 'm' }, 100);
  assert.equal(budget, null);
});

// ── proxy 集成（mock upstream）──────────────────────────────────────────────

function mockUpstream(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function call(base, body) {
  return fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer gw-test-key', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function setupBudget(imageByteBudgetMb = 1) {
  const seen = [];
  const upstream = await mockUpstream((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'cmpl-1',
        model: 'vision-model',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 9, completion_tokens: 3 },
      }));
    });
  });
  const events = new EventLog(50);
  const providers = [{
    id: 'vision',
    displayName: 'vision-provider',
    type: 'glm',
    baseUrl: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
    apiKeyRef: 'env:IMAGE_BUDGET_TEST_KEY',
    models: ['vision-model'],
    modelDefs: { 'vision-model': ['text', 'image'] }, // 视觉模型：无 visionRouting，F7 补位场景
  }];
  const handler = createRequestHandler({
    config: { gateway: { keys: ['gw-test-key'], imageByteBudgetMb } },
    catalog: { providers },
    events,
    quotaStore: { snapshot: () => ({}) },
  });
  const gw = await new Promise((resolve) => {
    const server = http.createServer((req, res) => Promise.resolve(handler(req, res)).catch(() => res.destroy()));
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
  process.env.IMAGE_BUDGET_TEST_KEY = 'dummy';
  return { seen, events, gw, upstream };
}

test('proxy: 视觉模型超预算 → upstream 收到已消费图占位+新图像素；image_budget_evict 事件落账', async () => {
  const t = await setupBudget(1); // 预算 1MiB
  try {
    const old1 = img(700 * 1024);
    const fresh = img(500 * 1024);
    const resp = await call(t.gw.url, {
      model: 'vision-model',
      stream: false,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '看这张' }, old1] },
        { role: 'assistant', content: '是一只猫' },
        { role: 'user', content: [fresh] },
      ],
    });
    assert.equal(resp.status, 200);
    assert.equal(t.seen.length, 1);
    const sent = t.seen[0];
    assert.equal(sent.model, 'vision-model', '无 visionRouting：模型不改写');
    assert.deepEqual(sent.messages[0].content.at(-1), PLACEHOLDER, '已消费老图 → 占位文本');
    assert.deepEqual(sent.messages[2].content, [fresh], '未消费新图 → 像素透传');
    const ev = t.events.list({ type: 'image_budget_evict' });
    assert.equal(ev.length, 1);
    assert.equal(ev[0].model, 'vision-model');
    assert.equal(ev[0].evicted, 1);
    assert.equal(ev[0].keptImages, 1);
    assert.equal(ev[0].budgetBytes, 1024 * 1024);
    assert.equal(ev[0].beforeBytes, old1.image_url.url.length + fresh.image_url.url.length);
    assert.equal(ev[0].afterBytes, fresh.image_url.url.length);
    assert.equal(ev[0].path, 'chat');
  } finally {
    delete process.env.IMAGE_BUDGET_TEST_KEY;
    t.gw.server.close();
    t.upstream.server.close();
  }
});

test('proxy: 只有未消费图超预算 → body 原样转发 + evicted=0 事件（不静默）', async () => {
  const t = await setupBudget(1);
  try {
    const a = img(600 * 1024);
    const b = img(600 * 1024);
    const resp = await call(t.gw.url, {
      model: 'vision-model',
      stream: false,
      messages: [{ role: 'user', content: [a, b] }], // 无 assistant 应答：全部未消费
    });
    assert.equal(resp.status, 200);
    assert.deepEqual(t.seen[0].messages[0].content, [a, b], '无可淘汰：像素原样到 upstream');
    const ev = t.events.list({ type: 'image_budget_evict' });
    assert.equal(ev.length, 1);
    assert.equal(ev[0].evicted, 0);
    assert.equal(ev[0].keptImages, 2);
  } finally {
    delete process.env.IMAGE_BUDGET_TEST_KEY;
    t.gw.server.close();
    t.upstream.server.close();
  }
});

test('proxy: 预算关闭（0）→ 超大图全量透传，无事件', async () => {
  const t = await setupBudget(0);
  try {
    const a = img(1200 * 1024);
    const b = img(300 * 1024);
    const resp = await call(t.gw.url, {
      model: 'vision-model',
      stream: false,
      messages: [
        { role: 'user', content: [a] },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: [b] },
      ],
    });
    assert.equal(resp.status, 200);
    assert.deepEqual(t.seen[0].messages[0].content, [a], '预算关闭：已消费图也不动');
    assert.equal(t.events.list({ type: 'image_budget_evict' }).length, 0);
  } finally {
    delete process.env.IMAGE_BUDGET_TEST_KEY;
    t.gw.server.close();
    t.upstream.server.close();
  }
});
