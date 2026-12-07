// provider-quota-drivers.test.js — MG71: unit tests for the 6 vendor quota
// driver modules (glm / deepseek / codex / claude / dashscope / gemini).
// Each module delegates to the legacy src/ops helpers (whose fixtures keep
// their own tests intact); here we verify the driver-level contract shapes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import * as glm from '../src/providers/glm/quota.js';
import * as deepseek from '../src/providers/deepseek/quota.js';
import * as codex from '../src/providers/codex/quota.js';
import * as claude from '../src/providers/claude/quota.js';
import * as dashscope from '../src/providers/dashscope/quota.js';
import * as gemini from '../src/providers/gemini/quota.js';
import geminiManifest from '../src/providers/gemini/manifest.js';
import { parseAntigravityUsage, validateAntigravityQuota } from '../src/monitor/antigravity-local.js';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const jsonResp = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

// ── glm ────────────────────────────────────────────────────────────────────

test('glm: isConfigured requires baseUrl; resolveQuotaBase maps monitor origin', () => {
  assert.equal(glm.isConfigured({ baseUrl: 'https://open.bigmodel.cn/api/paas/v4' }), true);
  assert.equal(glm.isConfigured({}), false);
  assert.equal(glm.isConfigured(null), false);
  assert.equal(glm.resolveQuotaBase({ baseUrl: 'https://open.bigmodel.cn/api/paas/v4' }), 'https://open.bigmodel.cn');
  assert.equal(glm.resolveQuotaBase({ baseUrl: 'https://api.z.ai/api/paas/v4' }), 'https://api.z.ai');
});

test('glm: probe normalizes tiers and level from the monitor endpoint', async () => {
  let called;
  const fetch = async (url, opts) => {
    called = { url, opts };
    return jsonResp(JSON.parse(readFileSync(join(fixtures, 'glm-quota-personal.json'), 'utf8')));
  };
  const res = await glm.probe({
    provider: { id: 'glm-main', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKeyRef: 'env:GLM_KEY' },
    resolveRef: (ref) => (ref === 'env:GLM_KEY' ? 'raw-key' : null),
    fetch,
  });
  assert.equal(called.url, 'https://open.bigmodel.cn/api/monitor/usage/quota/limit');
  assert.equal(called.opts.headers.Authorization, 'raw-key');
  assert.equal(res.ok, true);
  assert.equal(res.level, 'MAX3');
  assert.equal(res.tiers.fiveHour.usedPercent, 26.0);
  assert.equal(res.tiers.weekly.usedPercent, 5.0);
  assert.deepEqual(Object.keys(res.tiers).sort(), ['fiveHour', 'weekly']);
});

test('glm: probe reports missing key and API errors as { ok:false, error }', async () => {
  const missing = await glm.probe({
    provider: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKeyRef: 'env:NOPE' },
    resolveRef: () => null,
  });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /apiKeyRef unresolved/);

  const apiErr = await glm.probe({
    provider: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKeyRef: 'env:GLM_KEY' },
    resolveRef: () => 'k',
    fetch: async () => jsonResp(JSON.parse(readFileSync(join(fixtures, 'glm-quota-error.json'), 'utf8')), 200),
  });
  assert.equal(apiErr.ok, false);
  assert.match(apiErr.error, /token is invalid/);
});

test('glm: probe maps a throwing resolveRef to { ok:false, error } instead of rejecting', async () => {
  const res = await glm.probe({
    provider: { id: 'glm-main', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKeyRef: 'env:GLM_KEY' },
    resolveRef: () => { throw new Error('env store blew up'); },
    fetch: async () => { throw new Error('fetch must not be reached'); },
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /apiKeyRef resolution failed: env store blew up/);
});

test('glm: probe falls back to config.js resolveRef (env) when none is passed', async () => {
  const prev = process.env.MG71_GLM_TEST_KEY;
  process.env.MG71_GLM_TEST_KEY = 'env-fallback-key';
  try {
    let auth;
    const res = await glm.probe({
      provider: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKeyRef: 'env:MG71_GLM_TEST_KEY' },
      fetch: async (url, opts) => {
        auth = opts.headers.Authorization;
        return jsonResp({ success: true, data: { level: 'PRO', limits: [] } });
      },
    });
    assert.equal(auth, 'env-fallback-key');
    assert.equal(res.ok, true);
    assert.equal(res.level, 'PRO');
    assert.equal(res.tiers.fiveHour, null);
    assert.equal(res.tiers.weekly, null);
  } finally {
    if (prev === undefined) delete process.env.MG71_GLM_TEST_KEY;
    else process.env.MG71_GLM_TEST_KEY = prev;
  }
});

// ── deepseek ───────────────────────────────────────────────────────────────

test('deepseek: isConfigured requires baseUrl; resolveQuotaBase derives origin', () => {
  assert.equal(deepseek.isConfigured({ baseUrl: 'https://api.deepseek.com/v1' }), true);
  assert.equal(deepseek.isConfigured({}), false);
  assert.equal(deepseek.resolveQuotaBase({ baseUrl: 'https://api.deepseek.com/v1' }), 'https://api.deepseek.com');
  assert.equal(deepseek.resolveQuotaBase({ baseUrl: 'not-a-url' }), 'https://api.deepseek.com');
});

test('deepseek: probe returns balance shape from /user/balance', async () => {
  let called;
  const fetch = async (url, opts) => {
    called = { url, opts };
    return jsonResp({
      is_available: true,
      balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }],
    });
  };
  const res = await deepseek.probe({
    provider: { id: 'ds', baseUrl: 'https://api.deepseek.com/v1', apiKeyRef: 'env:DS_KEY' },
    resolveRef: (ref) => (ref === 'env:DS_KEY' ? 'sk-ds' : null),
    fetch,
  });
  assert.equal(called.url, 'https://api.deepseek.com/user/balance');
  assert.equal(called.opts.headers.Authorization, 'Bearer sk-ds');
  assert.equal(res.ok, true);
  assert.equal(res.isAvailable, true);
  assert.deepEqual(res.balance, { currency: 'CNY', total: '110.00', granted: '10.00', toppedUp: '100.00' });
});

test('deepseek: probe maps auth failure to { ok:false, error }', async () => {
  const res = await deepseek.probe({
    provider: { baseUrl: 'https://api.deepseek.com/v1', apiKeyRef: 'env:DS_KEY' },
    resolveRef: () => 'sk-bad',
    fetch: async () => jsonResp({ error: 'x' }, 401),
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /auth failed \(HTTP 401\)/);
});

test('deepseek: probe maps a throwing resolveRef to { ok:false, error } instead of rejecting', async () => {
  const res = await deepseek.probe({
    provider: { baseUrl: 'https://api.deepseek.com/v1', apiKeyRef: 'env:DS_KEY' },
    resolveRef: () => { throw new Error('boom'); },
    fetch: async () => { throw new Error('fetch must not be reached'); },
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /apiKeyRef resolution failed: boom/);
});

// ── codex ──────────────────────────────────────────────────────────────────

const codexUsageBody = {
  plan_type: 'pro',
  rate_limit: {
    primary_window: { used_percent: 40, reset_at: 1790000000, limit_window_seconds: 18000 },
    secondary_window: { used_percent: 10, reset_at: 1790400000, limit_window_seconds: 604800 },
  },
};

const codexRegistry = (tokenManager) => ({ get: (id) => (id === 'codex-main' ? { runtime: { tokenManager } } : undefined) });

test('codex: isConfigured is always true; resolveQuotaBase is the WHAM origin', () => {
  assert.equal(codex.isConfigured({ id: 'codex-main' }), true);
  assert.equal(codex.isConfigured(null), true);
  assert.equal(codex.resolveQuotaBase(), 'https://chatgpt.com');
});

test('codex: probe maps plan → level (plan kept) and returns tiers', async () => {
  let called;
  const fetch = async (url, opts) => {
    called = { url, opts };
    return jsonResp(codexUsageBody);
  };
  const res = await codex.probe({
    provider: { id: 'codex-main', baseUrl: 'https://chatgpt.com/backend-api' },
    registry: codexRegistry({
      getAccessToken: async () => 'codex-token',
      credentials: { accountId: 'acc-42' },
    }),
    fetch,
  });
  assert.equal(called.url, 'https://chatgpt.com/backend-api/wham/usage');
  assert.equal(called.opts.headers.Authorization, 'Bearer codex-token');
  assert.equal(called.opts.headers['ChatGPT-Account-Id'], 'acc-42');
  assert.equal(res.ok, true);
  assert.equal(res.level, 'pro');
  assert.equal(res.plan, 'pro');
  assert.equal(res.tiers.fiveHour.usedPercent, 40);
  assert.equal(res.tiers.weekly.usedPercent, 10);
});

test('codex: probe maps a throwing registry.get to { ok:false, error } instead of rejecting', async () => {
  const res = await codex.probe({
    provider: { id: 'codex-main' },
    registry: { get: () => { throw new Error('registry snapshot locked'); } },
    fetch: async () => { throw new Error('fetch must not be reached'); },
  });
  assert.equal(res.ok, false);
  assert.equal(res.level, null);
  assert.equal(res.plan, null);
  assert.match(res.error, /codex registry lookup failed for codex-main \(registry snapshot locked\)/);
});

test('codex: probe accepts a registry entry whose runtime exposes getAccessToken directly', async () => {
  const res = await codex.probe({
    provider: { id: 'codex-main' },
    registry: { get: () => ({ getAccessToken: async () => 'tok', credentials: {} }) },
    fetch: async () => jsonResp(codexUsageBody),
  });
  assert.equal(res.ok, true);
  assert.equal(res.level, 'pro');
});

test('codex: probe reports missing registry/token as { ok:false, error }', async () => {
  const miss = await codex.probe({
    provider: { id: 'codex-main' },
    registry: { get: () => undefined },
    fetch: async () => jsonResp(codexUsageBody),
  });
  assert.equal(miss.ok, false);
  assert.match(miss.error, /registry miss/);
  const noRegistry = await codex.probe({ provider: { id: 'codex-main' }, fetch: async () => jsonResp(codexUsageBody) });
  assert.equal(noRegistry.ok, false);
  assert.match(noRegistry.error, /registry miss/);
  const noPlanBody = { rate_limit: { primary_window: { used_percent: 5, reset_at: 1790000000 } } };
  const noPlan = await codex.probe({
    provider: { id: 'codex-main' },
    registry: codexRegistry({ getAccessToken: async () => 't', credentials: {} }),
    fetch: async () => jsonResp(noPlanBody),
  });
  assert.equal(noPlan.ok, true);
  assert.equal(noPlan.level, null);
  assert.equal(noPlan.plan, null);
});

test('codex: probe maps auth failure to { ok:false, error } with null plan/level', async () => {
  const res = await codex.probe({
    provider: { id: 'codex-main' },
    registry: codexRegistry({ getAccessToken: async () => 'tok', credentials: {} }),
    fetch: async () => jsonResp({}, 401),
  });
  assert.equal(res.ok, false);
  assert.equal(res.level, null);
  assert.equal(res.plan, null);
  assert.match(res.error, /auth failed \(HTTP 401\)/);
});

// ── claude ─────────────────────────────────────────────────────────────────

const claudeUsageBody = {
  five_hour: { utilization: 30, resets_at: '2026-12-08T10:00:00Z' },
  seven_day: { utilization: 20, resets_at: '2026-12-10T10:00:00Z' },
  seven_day_opus: { utilization: 50, resets_at: '2026-12-10T10:00:00Z' },
  limits: [
    { kind: 'weekly_scoped', scope: { model: { display_name: 'Opus' } }, percent: 42, resets_at: '2026-12-10T12:00:00Z' },
    { kind: 'weekly_all', percent: 20, resets_at: '2026-12-10T10:00:00Z' },
  ],
};

// 两个同名归一 slug 的 scoped 模型（legacy seven_day_* 键与 limits display_name
// 各自入表、大小写不同）→ 驱动层必须给重复 id 加 -2/-3 确定性后缀
const claudeDupUsageBody = {
  five_hour: { utilization: 30, resets_at: '2026-12-08T10:00:00Z' },
  seven_day_claude_opus: { utilization: 55, resets_at: '2026-12-11T10:00:00Z' },
  limits: [
    { kind: 'weekly_scoped', scope: { model: { display_name: 'Claude Opus' } }, percent: 42, resets_at: '2026-12-10T12:00:00Z' },
    { kind: 'weekly_all', percent: 20, resets_at: '2026-12-10T10:00:00Z' },
  ],
};

const claudeNow = () => Date.parse('2026-12-05T00:00:00Z');
const claudeFs = (creds) => ({ readFileSync: () => JSON.stringify(creds) });
const claudeCreds = { claudeAiOauth: { accessToken: 'at', refreshToken: 'rt', expiresAt: claudeNow() + 3600_000 } };

test('claude: isConfigured requires credentialFile; resolveQuotaBase is the API origin', () => {
  assert.equal(claude.isConfigured({ credentialFile: '/creds.json' }), true);
  assert.equal(claude.isConfigured({}), false);
  assert.equal(claude.resolveQuotaBase(), 'https://api.anthropic.com');
});

test('claude: probe builds unified subBuckets from weeklyModels (legacy array kept)', async () => {
  let called;
  const fetch = async (url, opts) => {
    called = { url, opts };
    return jsonResp(claudeUsageBody);
  };
  const res = await claude.probe({
    provider: { credentialFile: '/creds.json' },
    fetch,
    fs: claudeFs(claudeCreds),
    now: claudeNow,
  });
  assert.equal(called.url, 'https://api.anthropic.com/api/oauth/usage');
  assert.equal(called.opts.headers.Authorization, 'Bearer at');
  assert.equal(res.ok, true);
  assert.equal(res.level, null);
  assert.equal(res.tiers.fiveHour.usedPercent, 30);
  assert.equal(res.tiers.weekly.usedPercent, 42);
  assert.ok(Array.isArray(res.tiers.weeklyModels), 'legacy weeklyModels kept for compat');
  assert.deepEqual(res.tiers.subBuckets, [
    {
      id: 'opus',
      label: 'Opus',
      fiveHour: null,
      weekly: { usedPercent: 42, resetsAt: '2026-12-10T12:00:00.000Z', resetMs: Date.parse('2026-12-10T12:00:00Z') },
    },
    {
      id: 'model',
      label: '全局',
      fiveHour: null,
      weekly: { usedPercent: 20, resetsAt: '2026-12-10T10:00:00.000Z', resetMs: Date.parse('2026-12-10T10:00:00Z') },
    },
  ]);
});

test('claude: probe disambiguates duplicate sub-bucket ids with deterministic -2/-3 suffixes', async () => {
  const res = await claude.probe({
    provider: { credentialFile: '/creds.json' },
    fetch: async () => jsonResp(claudeDupUsageBody),
    fs: claudeFs(claudeCreds),
    now: claudeNow,
  });
  assert.equal(res.ok, true);
  // 'claude_opus'（legacy seven_day_* 键）与 'Claude Opus'（limits display_name）
  // 是两个不同条目，但归一 slug 都是 'claude-opus' → 第二个必须带 -2 后缀，不碰撞
  assert.deepEqual(res.tiers.subBuckets.map((b) => [b.id, b.label]), [
    ['claude-opus', 'claude_opus'],
    ['claude-opus-2', 'Claude Opus'],
    ['model', '全局'],
  ]);
  const ids = res.tiers.subBuckets.map((b) => b.id);
  assert.equal(new Set(ids).size, ids.length, 'sub-bucket ids must stay unique');
});

test('claude: probe reports expired credentials as { ok:false, error }', async () => {
  const res = await claude.probe({
    provider: { credentialFile: '/creds.json' },
    fetch: async () => jsonResp(claudeUsageBody),
    fs: claudeFs({ claudeAiOauth: { accessToken: 'at', expiresAt: claudeNow() - 1000 } }),
    now: claudeNow,
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /expired/);
});

// ── dashscope ──────────────────────────────────────────────────────────────

const bssBody = (total) => ({ Success: true, Data: { Currency: 'CNY', AvailableAmount: total, AvailableCashAmount: '9.73', CreditAmount: '10' } });
const dsProvider = {
  id: 'dashscope',
  quota: { balanceAccessKeyIdRef: 'env:BSS_AK_ID', balanceAccessKeySecretRef: 'env:BSS_AK_SECRET' },
};
const dsResolve = (ref) => (ref === 'env:BSS_AK_ID' ? 'LTAI5test' : ref === 'env:BSS_AK_SECRET' ? 'secret' : null);

test('dashscope: isConfigured requires both quota AK refs to resolve', () => {
  assert.equal(dashscope.isConfigured(dsProvider, { resolveRef: dsResolve }), true);
  assert.equal(dashscope.isConfigured({ quota: { balanceAccessKeyIdRef: 'env:BSS_AK_ID' } }, { resolveRef: dsResolve }), false);
  assert.equal(dashscope.isConfigured({ quota: { balanceAccessKeyIdRef: 'env:NOPE', balanceAccessKeySecretRef: 'env:NOPE2' } }, { resolveRef: () => null }), false);
  assert.equal(dashscope.isConfigured({}, { resolveRef: dsResolve }), false);
  // legacy flat refs (unit-test compat with the pre-unified config shape)
  assert.equal(dashscope.isConfigured({ balanceAccessKeyIdRef: 'env:BSS_AK_ID', balanceAccessKeySecretRef: 'env:BSS_AK_SECRET' }, { resolveRef: dsResolve }), true);
});

test('dashscope: resolveQuotaBase is the BSS origin', () => {
  assert.equal(dashscope.resolveQuotaBase(), 'https://business.aliyuncs.com');
});

test('dashscope: probe returns balance with isAvailable derived from total', async () => {
  let called;
  const fetch = async (url, opts) => {
    called = { url, opts };
    return jsonResp(bssBody('19.73'));
  };
  const res = await dashscope.probe({ provider: dsProvider, resolveRef: dsResolve, fetch });
  assert.equal(called.url.startsWith('https://business.aliyuncs.com/?'), true);
  assert.equal(res.ok, true);
  assert.equal(res.isAvailable, true);
  assert.deepEqual(res.balance, { currency: 'CNY', total: '19.73', cash: '9.73', credit: '10' });

  const zero = await dashscope.probe({ provider: dsProvider, resolveRef: dsResolve, fetch: async () => jsonResp(bssBody('0')) });
  assert.equal(zero.ok, true);
  assert.equal(zero.isAvailable, false);
});

test('dashscope: probe reports unresolved keys and API errors', async () => {
  const missing = await dashscope.probe({ provider: dsProvider, resolveRef: () => null, fetch: async () => jsonResp(bssBody('1')) });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /missing aliyun access key/);

  const apiErr = await dashscope.probe({
    provider: dsProvider,
    resolveRef: dsResolve,
    fetch: async () => jsonResp({ Code: 'InvalidAccessKeyId.NotFound', Message: 'bad key' }, 400),
  });
  assert.equal(apiErr.ok, false);
  assert.match(apiErr.error, /bss balance http 400 InvalidAccessKeyId.NotFound/);
});

test('dashscope: probe maps a throwing resolveRef to { ok:false, error } instead of rejecting', async () => {
  const res = await dashscope.probe({
    provider: dsProvider,
    resolveRef: () => { throw new Error('secret store unavailable'); },
    fetch: async () => { throw new Error('fetch must not be reached'); },
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /aliyun access key resolution failed: secret store unavailable/);
});

// ── gemini ─────────────────────────────────────────────────────────────────

const ULTRA = JSON.parse(readFileSync(join(fixtures, 'antigravity-usage-ultra.json'), 'utf8'));
const now = Date.parse('2026-11-26T06:00:00Z');
const ultraSnapshot = validateAntigravityQuota(
  { quota: { ...parseAntigravityUsage(ULTRA), account: 'new***t@gmail.com' }, fetchedAt: '2026-11-26T06:00:00Z' },
  now,
);

test('gemini: must not export probe (observed-push never polls)', () => {
  assert.equal('probe' in gemini, false);
  assert.equal(typeof gemini.normalizeObservedQuota, 'function');
});

test('gemini: normalizeObservedQuota maps groups → subBuckets and normalizes level via manifest', () => {
  const res = gemini.normalizeObservedQuota(ultraSnapshot, geminiManifest);
  assert.equal(res.ok, true);
  assert.equal(res.level, 'Ultra', 'Google AI Ultra → Ultra via manifest.plan.normalize');
  assert.deepEqual(res.tiers.fiveHour, ultraSnapshot.fiveHour);
  assert.deepEqual(res.tiers.weekly, ultraSnapshot.weekly);
  assert.deepEqual(res.tiers.groups, ultraSnapshot.groups);
  assert.deepEqual(res.tiers.subBuckets, [
    {
      id: 'claude-and-gpt-models',
      label: 'Claude and GPT models',
      fiveHour: { usedPercent: 50, resetsAt: null },
      weekly: { usedPercent: 0, resetsAt: null },
    },
  ]);
  assert.equal(res.account, 'new***t@gmail.com');
  assert.equal(res.fetchedAt, '2026-11-26T06:00:00.000Z');
  assert.equal(res.stale, false);
});

test('gemini: normalizeObservedQuota without manifest passes level through raw', () => {
  const res = gemini.normalizeObservedQuota({ ...ultraSnapshot, level: 'Google AI Ultra' });
  assert.equal(res.level, 'Google AI Ultra');
});

test('gemini: normalizeObservedQuota disambiguates duplicate group ids with deterministic -2/-3 suffixes', () => {
  const res = gemini.normalizeObservedQuota({
    fiveHour: { usedPercent: 10, resetsAt: null },
    weekly: { usedPercent: 5, resetsAt: null },
    groups: [
      { name: 'Claude and GPT models', fiveHour: { usedPercent: 50, resetsAt: null }, weekly: { usedPercent: 0, resetsAt: null } },
      { name: 'claude-and-gpt-models', fiveHour: { usedPercent: 12, resetsAt: null }, weekly: { usedPercent: 3, resetsAt: null } },
      { name: 'Claude and GPT models', fiveHour: { usedPercent: 1, resetsAt: null }, weekly: { usedPercent: 2, resetsAt: null } },
    ],
    fetchedAt: '2026-11-26T06:00:00.000Z',
  }, geminiManifest);
  assert.deepEqual(res.tiers.subBuckets.map((b) => [b.id, b.label]), [
    ['claude-and-gpt-models', 'Claude and GPT models'],
    ['claude-and-gpt-models-2', 'claude-and-gpt-models'],
    ['claude-and-gpt-models-3', 'Claude and GPT models'],
  ]);
  const ids = res.tiers.subBuckets.map((b) => b.id);
  assert.equal(new Set(ids).size, ids.length, 'sub-bucket ids must stay unique');
});

test('gemini: snapshot without groups omits subBuckets/groups; stale flag passes through', () => {
  const res = gemini.normalizeObservedQuota(
    { fiveHour: { usedPercent: 10, resetsAt: null }, weekly: { usedPercent: 5, resetsAt: null }, fetchedAt: '2026-11-26T06:00:00.000Z', stale: true },
    geminiManifest,
  );
  assert.equal('subBuckets' in res.tiers, false);
  assert.equal('groups' in res.tiers, false);
  assert.equal(res.stale, true);
  assert.equal('account' in res, false);
  assert.equal(res.level, null);
});
