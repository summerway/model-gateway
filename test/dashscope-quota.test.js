// dashscope-quota.test.js — 阿里云百炼展示位余额探测（BSS QueryAccountBalance）：
// 签名 URL 结构、响应/错误映射、QuotaProbe DashScope 渠道与快照。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { validateConfig } from '../src/config.js';
import { createRequestHandler } from '../src/gateway/router.js';
import { UsageLog } from '../src/monitor/store.js';
import { signedBalanceUrl, probeAliyunBalance, BSS_API_BASE } from '../src/ops/aliyun-bss.js';
import { QuotaProbe } from '../src/ops/jobs/quota-probe.js';
import { EventLog } from '../src/events.js';

// ── 签名 URL 结构（RPC v1 HMAC-SHA1）──

test('signedBalanceUrl: 参数排序 + RFC3986 percentEncode + HMAC-SHA1 结构', () => {
  const url = new URL(signedBalanceUrl({
    accessKeyId: 'LTAI5test',
    accessKeySecret: 'secret',
    timestamp: '2026-10-26T04:00:00Z',
    nonce: 'nonce-1',
  }));
  assert.equal(url.origin, BSS_API_BASE); // business.aliyuncs.com（bssopenapi 已退役）
  const q = url.searchParams;
  assert.equal(q.get('Action'), 'QueryAccountBalance');
  assert.equal(q.get('Version'), '2017-12-14');
  assert.equal(q.get('Format'), 'JSON');
  assert.equal(q.get('SignatureMethod'), 'HMAC-SHA1');
  assert.equal(q.get('SignatureVersion'), '1.0');
  assert.equal(q.get('AccessKeyId'), 'LTAI5test');
  assert.equal(q.get('Timestamp'), '2026-10-26T04:00:00Z');
  assert.equal(q.get('SignatureNonce'), 'nonce-1');
  // 签名可独立复算：canonical = 排序参数（percentEncode 后）join '&'，再整体
  // percentEncode 进 StringToSign = GET&%2F&<canon>；key = secret + '&'
  const pct = (s) => encodeURIComponent(s).replace(/\+/g, '%20').replace(/\*/g, '%2A').replace(/%7E/g, '~');
  const canon = [...url.searchParams.entries()]
    .filter(([k]) => k !== 'Signature')
    .map(([k, v]) => `${k}=${pct(v)}`)
    .sort()
    .join('&');
  const expect = createHmac('sha1', 'secret&').update(`GET&%2F&${pct(canon)}`).digest('base64');
  assert.equal(q.get('Signature'), expect);
});

test('signedBalanceUrl: 冒号时间戳被编码（query 安全）', () => {
  const raw = signedBalanceUrl({
    accessKeyId: 'id', accessKeySecret: 's',
    timestamp: '2026-10-26T04:00:00Z', nonce: 'n',
  });
  assert.doesNotMatch(raw.slice(raw.indexOf('?')), /:/); // 查询串无裸冒号
});

// ── probeAliyunBalance 响应/错误映射 ──

const OK_BODY = {
  Success: true, Code: '200', Message: 'successful',
  Data: {
    AvailableAmount: '19.73', AvailableCashAmount: '19.73',
    CreditAmount: '0.00', MybankCreditAmount: '0.00', Currency: 'CNY',
  },
};

test('probeAliyunBalance: happy path → balance 映射（total/cash/credit）', async () => {
  let seenUrl = '';
  const r = await probeAliyunBalance({
    accessKeyId: 'id', accessKeySecret: 'sec',
    fetch: async (u) => { seenUrl = u; return { ok: true, status: 200, json: async () => OK_BODY }; },
  });
  assert.match(seenUrl, /\?AccessKeyId=/); // query 带公共参数
  assert.equal(r.ok, true);
  assert.deepEqual(r.balance, { currency: 'CNY', total: '19.73', cash: '19.73', credit: '0.00' });
});

test('probeAliyunBalance: 403（RAM 授权未生效）→ ok:false 带 Code/Message', async () => {
  const r = await probeAliyunBalance({
    accessKeyId: 'id', accessKeySecret: 'sec',
    fetch: async () => ({
      ok: false, status: 403,
      json: async () => ({ Success: false, Code: 'Forbidden.RAM', Message: 'not authorized' }),
    }),
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /403/);
  assert.match(r.error, /Forbidden\.RAM/);
  assert.match(r.error, /not authorized/);
});

test('probeAliyunBalance: 网络错误 / 非 JSON / Success:false / 缺凭据', async () => {
  const net = await probeAliyunBalance({
    accessKeyId: 'id', accessKeySecret: 'sec',
    fetch: async () => { throw new Error('ECONNRESET'); },
  });
  assert.equal(net.ok, false);
  assert.match(net.error, /network error/);

  const nonJson = await probeAliyunBalance({
    accessKeyId: 'id', accessKeySecret: 'sec',
    fetch: async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad'); } }),
  });
  assert.equal(nonJson.ok, false);
  assert.match(nonJson.error, /unexpected response/);

  const noData = await probeAliyunBalance({
    accessKeyId: 'id', accessKeySecret: 'sec',
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ Success: false }) }),
  });
  assert.equal(noData.ok, false);

  assert.equal((await probeAliyunBalance({ accessKeyId: null, accessKeySecret: null })).ok, false);
});

const DASHSCOPE = { id: 'bailian', driver: 'dashscope' };
const BSS_REFS = { balanceAccessKeyIdRef: 'env:BSS_AK_ID', balanceAccessKeySecretRef: 'env:BSS_AK_SEC' };

test('DashScope custom ID links dashboard, embeddings usage and failure events', async t => {
  const keyName = 'MG74A_BAILIAN_KEY';
  const workspaceName = 'MG74A_BAILIAN_WORKSPACE';
  const gatewayKeyName = 'MG74A_BAILIAN_GATEWAY';
  process.env[keyName] = 'test-key';
  process.env[workspaceName] = 'test-workspace';
  process.env[gatewayKeyName] = 'test-gateway';
  t.after(() => {
    delete process.env[keyName];
    delete process.env[workspaceName];
    delete process.env[gatewayKeyName];
  });
  const config = validateConfig({ gateway: { keys: [`env:${gatewayKeyName}`] }, providers: [{
    ...DASHSCOPE, apiKeyRef: `env:${keyName}`, workspaceIdRef: `env:${workspaceName}`,
    models: ['text-embedding-v4'], displayName: 'Bailian embeddings', badge: 'Custom badge',
    plan: 'Custom plan', desc: 'Custom description',
  }] });
  const events = new EventLog(10);
  const usageLog = new UsageLog({ file: null, dbFile: null });
  let failCompatible = false;
  const handler = createRequestHandler({
    config, catalog: { providers: config.providers }, events, usageLog,
    fetch: async url => url.includes('/compatible-mode/') && !failCompatible
      ? Response.json({ data: [{ index: 0, embedding: [1, 2] }], usage: { total_tokens: 2 } })
      : Response.json({ message: 'upstream failure' }, { status: 500 }),
  });
  const server = http.createServer(handler);
  t.after(() => {
    server.closeAllConnections();
    server.close();
    usageLog.close();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dashboard = await fetch(`${base}/internal/dashboard`);
  assert.equal(dashboard.status, 200);
  const { providers } = await dashboard.json();
  const card = providers.find(provider => provider.id === 'bailian');
  assert.equal(card.displayName, 'Bailian embeddings');
  assert.equal(card.badge, 'Custom badge');
  assert.equal(card.plan, 'Custom plan');
  assert.equal(card.desc, 'Custom description');

  const embed = () => fetch(`${base}/v1/embeddings`, {
    method: 'POST', headers: { authorization: 'Bearer test-gateway', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'text-embedding-v4', input: 'hello' }),
  });
  const degraded = await embed();
  assert.equal(degraded.status, 200);
  assert.deepEqual((await degraded.json()).data[0].embedding, [1, 2]);
  failCompatible = true;
  const failed = await embed();
  assert.equal(failed.status, 502);
  await failed.json();
  delete process.env[keyName];
  const missing = await embed();
  assert.equal(missing.status, 500);
  await missing.json();

  const { logs } = usageLog.query({ from: new Date(Date.now() - 60_000), to: new Date(Date.now() + 1000) });
  assert.deepEqual(logs.map(({ status, providerId }) => [status, providerId]), [
    [500, 'bailian'], [502, 'bailian'], [200, 'bailian'],
  ]);
  for (const type of ['embeddings_degraded', 'embeddings_error']) {
    assert.deepEqual(events.list({ type }).map(event => event.providerId), ['bailian']);
  }
});

test('QuotaProbe: 余额 ref 配齐 → 按配置 ID 暴露 DashScope 快照', async () => {
  process.env.BSS_AK_ID = 'LTAI5test';
  process.env.BSS_AK_SEC = 'sec';
  const probe = new QuotaProbe({
    providers: [{ ...DASHSCOPE, quota: BSS_REFS }],
    jobs: { probe: { intervalSec: 300, cacheTtlSec: 300 } },
    events: new EventLog(10),
    fetch: async () => ({ ok: true, status: 200, json: async () => OK_BODY }),
    now: () => 1_700_000_000_000,
  });
  try {
    assert.deepEqual([...probe.state.keys()], ['bailian']);
    const r = await probe.refresh('bailian', { force: true });
    assert.equal(r.ok, true);
    const snap = probe.snapshot().bailian;
    assert.equal(snap.ok, true);
    assert.equal(snap.quotaBase, BSS_API_BASE);
    assert.equal(snap.balance.total, '19.73');
    assert.equal(snap.balance.currency, 'CNY');
    assert.equal(snap.tiers, null);
    assert.equal(snap.stale, false);
  } finally {
    delete process.env.BSS_AK_ID;
    delete process.env.BSS_AK_SEC;
  }
});

test('QuotaProbe: 未配 balance ref → 无 dashscope 条目（卡片维持静态声明）', () => {
  const probe = new QuotaProbe({
    providers: [DASHSCOPE], jobs: {}, events: new EventLog(10),
  });
  assert.equal(probe.state.size, 0);
});

test('QuotaProbe: balance ref 解析失败（env 缺失）→ 同样不入列', () => {
  const probe = new QuotaProbe({
    providers: [{ ...DASHSCOPE, quota: {
      balanceAccessKeyIdRef: 'env:BSS_MISSING_1', balanceAccessKeySecretRef: 'env:BSS_MISSING_2',
    } }], jobs: {}, events: new EventLog(10),
  });
  assert.equal(probe.state.size, 0);
});

test('QuotaProbe: aliyun 探测失败 → backoff + probe_error 事件，快照 ok:false', async () => {
  process.env.BSS_AK_ID = 'LTAI5test';
  process.env.BSS_AK_SEC = 'sec';
  const events = new EventLog(10);
  const probe = new QuotaProbe({
    providers: [{ ...DASHSCOPE, ...BSS_REFS }], jobs: { probe: {} }, events,
    fetch: async () => ({ ok: false, status: 403, json: async () => ({ Code: 'Forbidden.RAM' }) }),
    now: () => 1_700_000_000_000,
  });
  try {
    const r = await probe.refresh('bailian', { force: true });
    assert.equal(r, null);
    const snap = probe.snapshot().bailian;
    assert.equal(snap.ok, false);
    assert.match(snap.lastError, /403/);
    assert.equal(snap.backingOff, true);
    assert.equal(events.list({ limit: 5 }).some((e) => e.type === 'probe_error' && e.providerId === 'bailian'), true);
  } finally {
    delete process.env.BSS_AK_ID;
    delete process.env.BSS_AK_SEC;
  }
});
