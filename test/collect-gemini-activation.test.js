// collect-gemini-activation.test.js — Mac 采集器侧 gemini 窗口激活执行器
// （src/collect/antigravity-activation.js）契约：领取（拉模式）→ agy print 模式
// 最小请求（真实用量才锚定窗口）→ 回报。覆盖：not-due 不执行、成功/失败回报
// 载荷、CLI 参数形态（--log-file /dev/null、--print-timeout、超时余量）、
// 网络 5xx 抛错（claim TTL 由网关侧自扫）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGeminiActivationRound, fetchAntigravityModels, readCachedAntigravityModels, readCachedAntigravityModelsWithStatus,
  DEFAULT_MODELS_INTERVAL_SEC, MIN_MODELS_INTERVAL_SEC, MODELS_PAYLOAD_MAX_BYTES, MODELS_FAILURE_BACKOFF_MS } from '../src/collect/antigravity-activation.js';
import { parseAgyModelsOutput } from '../src/providers/shared/agy-models.js';
import { runCollect } from '../src/collect/index.js';
import { SOURCES } from '../src/monitor/sources/index.js';

const URL_BASE = 'http://gateway:8080';
const AGY_MODELS_TEXT = readFileSync(new URL('./fixtures/agy-models.txt', import.meta.url), 'utf8');
const AGY_QUOTA_TEXT = readFileSync(new URL('./fixtures/antigravity-usage.json', import.meta.url), 'utf8');
const tempDir = (t) => { const d = mkdtempSync(join(tmpdir(), 'mg-gemini-act-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const CLAIM_DUE = {
  due: true, task: 'activate', claimId: 'gm-abc123',
  model: 'gemini-4-hydrogen-low', prompt: 'say ok', timeoutSec: 90,
  resetFor: '2026-12-01T00:00:00.000Z',
};

test('collect pushes quota without claiming activation for a non-delegated source', async (t) => {
  const home = tempDir(t);
  const bin = join(home, 'quota-cli');
  writeFileSync(bin, '');
  const source = SOURCES.get('codex');
  const quota = { fiveHour: { usedPercent: 10, resetsAt: null }, weekly: null, groups: [] };
  SOURCES.set(source.id, {
    ...source, supportsQuotaPush: true,
    quotaHooks: {
      ...SOURCES.get('antigravity').quotaHooks, wireProviderId: 'codex',
      defaultBin: () => bin, fetchQuota: async () => quota,
    },
  });
  t.after(() => SOURCES.set(source.id, source));
  const seen = [];
  const stateDir = join(home, 'state');
  assert.equal(await runCollect({
    argv: ['--once', '--sources=codex'], home, platform: 'linux', requireEnvFile: false,
    env: { MODEL_GATEWAY_URL: URL_BASE, USAGE_SYNC_KEY: 'test', USAGE_SYNC_STATE_DIR: stateDir, COLLECT_HEARTBEAT: '0' },
    log: () => {},
    fetchFn: async (url, init) => {
      seen.push({ path: url.pathname, body: JSON.parse(init.body) });
      return Response.json({ due: false });
    },
    execFileFn: (_bin, _args, _opts, callback) => callback(null, AGY_MODELS_TEXT),
  }), 0);
  assert.deepEqual(seen.map(({ path }) => path), ['/internal/usage/quota']);
  assert.equal(seen[0].body.source, 'codex');
  assert.deepEqual(seen[0].body.quota, quota);
  assert.equal(existsSync(join(stateDir, 'antigravity-models.json')), false);
});

function makeFetch({ claim = CLAIM_DUE, reportStatus = 200, claimStatus = 200, seen = [] } = {}) {
  return async (url, init) => {
    seen.push({ url: String(url), method: init?.method, body: init?.body ? JSON.parse(init.body) : null, auth: init?.headers?.authorization, contentType: init?.headers?.['content-type'] });
    if (String(url).endsWith('/claim')) {
      return new Response(JSON.stringify(claim), { status: claimStatus, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ recorded: true }), { status: reportStatus });
  };
}

test('collect skips discovery and activation after a failed quota sync, including during its backoff', async (t) => {
  const home = tempDir(t);
  const bin = join(home, 'agy');
  writeFileSync(bin, '');
  const quotaState = join(home, 'antigravity-quota.json');
  const oldAt = Date.now() - 600_000;
  writeFileSync(quotaState, JSON.stringify({ lastAttemptAt: oldAt, lastSuccessAt: oldAt, accountEpoch: 'epoch-a' }));
  const cli = [];
  const posts = [];
  const opts = {
    argv: ['--once', '--sources=antigravity'], home, platform: 'linux', requireEnvFile: false, log: () => {},
    env: { MODEL_GATEWAY_URL: URL_BASE, USAGE_SYNC_KEY: 'test', USAGE_SYNC_STATE_DIR: home,
      ANTIGRAVITY_CLI_BIN: bin, COLLECT_HEARTBEAT: '0' },
    execFileFn: (_bin, args, _opts, callback) => { cli.push(args); callback(new Error('quota lookup failed')); },
    fetchFn: async (url) => { posts.push(url.pathname); return Response.json({ due: false }); },
  };
  assert.equal(await runCollect(opts), 0);
  assert.equal(await runCollect(opts), 0);
  assert.equal(cli.length, 1);
  assert.deepEqual(cli[0].slice(0, 2), ['-p', '/usage']);
  assert.deepEqual(posts, []);
  assert.equal(JSON.parse(readFileSync(quotaState, 'utf8')).accountEpoch, 'epoch-a');
  assert.equal(existsSync(join(home, 'antigravity-models.json')), false);
});

test('collect refreshes and submits the catalog with quota when activation is disabled', async (t) => {
  const home = tempDir(t);
  const bin = join(home, 'agy');
  writeFileSync(bin, '');
  const posts = [];
  const cli = [];
  assert.equal(await runCollect({
    argv: ['--once', '--sources=antigravity'], home, platform: 'linux', requireEnvFile: false, log: () => {},
    env: { MODEL_GATEWAY_URL: URL_BASE, USAGE_SYNC_KEY: 'test', USAGE_SYNC_STATE_DIR: home,
      ANTIGRAVITY_CLI_BIN: bin, ANTIGRAVITY_ACTIVATION: '0', COLLECT_HEARTBEAT: '0' },
    execFileFn: (_bin, args, _opts, callback) => {
      cli.push(args.slice(0, 2));
      callback(null, args[0] === 'models' ? AGY_MODELS_TEXT : AGY_QUOTA_TEXT);
    },
    fetchFn: async (url, init) => { posts.push({ path: url.pathname, body: JSON.parse(init.body) }); return Response.json({ ok: true }); },
  }), 0);
  assert.deepEqual(cli, [['-p', '/usage'], ['models']]);
  assert.deepEqual(posts.map(({ path }) => path), ['/internal/usage/quota']);
  const cached = JSON.parse(readFileSync(join(home, 'antigravity-models.json'), 'utf8'));
  assert.deepEqual(posts[0].body.modelsCatalog, { status: 'fresh', models: parseAgyModelsOutput(AGY_MODELS_TEXT),
    fetchedAtMs: cached.fetchedAtMs, accountEpoch: posts[0].body.accountEpoch });
  assert.equal(cached.accountEpoch, posts[0].body.accountEpoch);
});

test('领取到点回合 → agy 最小请求 → 回报成功（载荷与 CLI 参数形态）', async () => {
  const seen = [];
  const execCalls = [];
  const execFileFn = (bin, args, opts, cb) => {
    execCalls.push({ bin, args, opts });
    cb(null, 'OK OK OK OK');
  };
  const round = await runGeminiActivationRound({
    bin: '/usr/local/bin/agy', url: URL_BASE, key: 'collector-key',
    fetchFn: makeFetch({ seen }), execFileFn,
  });
  assert.deepEqual(round, { ran: true, ok: true, durationMs: round.durationMs });

  // claim：POST + Bearer key
  assert.equal(seen[0].url, `${URL_BASE}/internal/activator/gemini/claim`);
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].auth, 'Bearer collector-key');
  // agy：print 模式最小请求，不落会话日志，print-timeout = 网关下发超时
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].bin, '/usr/local/bin/agy');
  assert.deepEqual(execCalls[0].args, [
    '-p', 'say ok', '--model', 'gemini-4-hydrogen-low', '--output-format', 'text',
    '--disable-slash-commands', '--print-timeout', '90s', '--log-file', '/dev/null',
  ]);
  // exec 超时 = CLI 超时 + 15s 冷启动余量
  assert.equal(execCalls[0].opts.timeout, 105_000);
  // 回报：claimId + 结果
  assert.equal(seen[1].url, `${URL_BASE}/internal/activator/gemini/result`);
  assert.deepEqual(seen[1].body, { claimId: 'gm-abc123', ok: true, status: 0, durationMs: seen[1].body.durationMs });
});

test('F-23: an account change during claim prevents the activation command', async () => {
  let matches = true;
  let executions = 0;
  const seen = [];
  const fetchClaim = makeFetch({ seen });
  const round = await runGeminiActivationRound({
    bin: 'agy', url: URL_BASE, key: 'k', verifyIdentity: () => matches,
    fetchFn: async (url, init) => {
      const response = await fetchClaim(url, init);
      if (url.pathname.endsWith('/claim')) matches = false;
      return response;
    },
    execFileFn: (bin, args, opts, cb) => { executions += 1; cb(null, 'OK'); },
  });
  assert.equal(executions, 0);
  assert.deepEqual(round, { ran: false, reason: 'identity_shifted' });
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1].body, { claimId: CLAIM_DUE.claimId, ok: false, error: 'local account switched before execution' });
});

test('F-23: an account change during activation prevents a success report', async () => {
  let matches = true;
  const seen = [];
  const round = await runGeminiActivationRound({
    bin: 'agy', url: URL_BASE, key: 'k', fetchFn: makeFetch({ seen }), verifyIdentity: () => matches,
    execFileFn: (bin, args, opts, cb) => { matches = false; cb(null, 'OK'); },
  });
  assert.equal(round.ran, true);
  assert.equal(round.ok, false);
  assert.equal(round.error, 'local account switched during execution');
  assert.equal(seen.length, 2);
  assert.equal(seen[1].url, `${URL_BASE}/internal/activator/gemini/result`);
  assert.equal(seen[1].body.claimId, CLAIM_DUE.claimId);
  assert.equal(seen[1].body.ok, false);
  assert.equal(seen[1].body.error, round.error);
});

test('失败回合：CLI 退出码与 stderr 载荷回报（网关侧退避/重试）', async () => {
  const seen = [];
  const execFileFn = (bin, args, opts, cb) => cb({ code: 1, stderr: 'quota exceeded' }, '');
  const round = await runGeminiActivationRound({
    bin: 'agy', url: URL_BASE, key: 'k', fetchFn: makeFetch({ seen }), execFileFn,
  });
  assert.equal(round.ran, true);
  assert.equal(round.ok, false);
  assert.equal(round.error, 'quota exceeded');
  assert.deepEqual(seen[1].body, { claimId: 'gm-abc123', ok: false, status: 1, error: 'quota exceeded', durationMs: seen[1].body.durationMs });
});

test('失败回合：真实 node execFile 错误形态（错误对象不带 stderr，它在回调第三参）—— stderr 必须被接住', async () => {
  // 2026-12-01 事故回归：错误 id 配置后 CLI 报「invalid model selection」在 stderr，
  // 但日志/事件里只有「Command failed: <argv>」，排障拿到的是无用信息
  const seen = [];
  const execFileFn = (bin, args, opts, cb) => cb({ code: 1, message: 'Command failed: agy -p ... --model gemini-9-wrong' }, '', 'error: invalid model selection (--model "gemini-9-wrong"): not recognized');
  const round = await runGeminiActivationRound({
    bin: 'agy', url: URL_BASE, key: 'k', fetchFn: makeFetch({ seen }), execFileFn,
  });
  assert.equal(round.ran, true);
  assert.equal(round.ok, false);
  assert.match(round.error, /invalid model selection/);
  assert.match(seen[1].body.error, /invalid model selection/, '回报给网关的 error 带真实原因');
});

test('空输出按失败处理（print 模式正常必有文本，宁可退避不误报成功）', async () => {
  const execFileFn = (bin, args, opts, cb) => cb(null, '   ');
  const round = await runGeminiActivationRound({ bin: 'agy', url: URL_BASE, key: 'k', fetchFn: makeFetch(), execFileFn });
  assert.equal(round.ran, true);
  assert.equal(round.ok, false);
  assert.equal(round.error, 'agy printed empty output');
});

test('not-due 是常态：不执行 CLI、不回报，响应 reason 透传', async () => {
  const seen = [];
  const execCalls = [];
  const round = await runGeminiActivationRound({
    bin: 'agy', url: URL_BASE, key: 'k',
    fetchFn: makeFetch({ claim: { due: false, reason: 'not yet reset', dueAt: '2026-12-01T05:00:00.000Z' }, seen }),
    execFileFn: (bin, args, opts, cb) => { execCalls.push(1); cb(null, 'OK'); },
  });
  assert.deepEqual(round, { ran: false, reason: 'not yet reset', dueAt: '2026-12-01T05:00:00.000Z' });
  assert.equal(execCalls.length, 0);
  assert.equal(seen.length, 1); // 只有 claim 一问，无 result 回报
});

test('claim 5xx / result 5xx → 抛错（调用方只记日志；claim TTL 网关侧自扫）', async () => {
  const execFileFn = (bin, args, opts, cb) => cb(null, 'OK OK');
  await assert.rejects(
    runGeminiActivationRound({ bin: 'agy', url: URL_BASE, key: 'k', fetchFn: makeFetch({ claimStatus: 500 }), execFileFn }),
    /claim HTTP 500/,
  );
  await assert.rejects(
    runGeminiActivationRound({ bin: 'agy', url: URL_BASE, key: 'k', fetchFn: makeFetch({ reportStatus: 502 }), execFileFn }),
    /result report HTTP 502/,
  );
});

test('常量契约：默认 2h、最小 300s、载荷上限 24 KiB', () => {
  assert.equal(DEFAULT_MODELS_INTERVAL_SEC, 7200);
  assert.equal(MIN_MODELS_INTERVAL_SEC, 300);
  assert.equal(MODELS_PAYLOAD_MAX_BYTES, 24 * 1024);
});

test('自定义 providerId：claim/result 路由到 /internal/activator/gemini-alt/*，未配置 models 时上报 unavailable', async () => {
  const seen = [];
  const execCalls = [];
  const execFileFn = (bin, args, opts, cb) => { execCalls.push(args); cb(null, 'OK OK'); };
  const round = await runGeminiActivationRound({ bin: 'agy', url: URL_BASE, key: 'k', providerId: 'gemini-alt', fetchFn: makeFetch({ seen }), execFileFn });
  assert.equal(round.ran, true);
  assert.equal(seen[0].url, `${URL_BASE}/internal/activator/gemini-alt/claim`);
  assert.equal(seen[1].url, `${URL_BASE}/internal/activator/gemini-alt/result`);
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].auth, 'Bearer k');
  assert.deepEqual(seen[0].body, { modelsStatus: 'unavailable' });
  assert.equal(seen[0].contentType, 'application/json');
  assert.equal(execCalls.length, 1); // agy print 执行照常
});

test('agy models 发现：首轮执行+原子落缓存+models 进 claim 体；2h 内走缓存；超 2h 刷新', async (t) => {
  const dir = tempDir(t);
  const stateFile = join(dir, 'antigravity-models.json');
  let clock = 1_700_000_000_000;
  const modelsCalls = [];
  const execFileFn = (bin, args, opts, cb) => {
    if (args[0] === 'models') { modelsCalls.push({ bin, args, opts }); return cb(null, AGY_MODELS_TEXT); }
    return cb(null, 'OK OK');
  };
  const roundOpts = { bin: '/usr/local/bin/agy', url: URL_BASE, key: 'k', execFileFn,
    modelsStateFile: stateFile, modelsIntervalMs: DEFAULT_MODELS_INTERVAL_SEC * 1000, now: () => clock, accountEpoch: 'epoch-a' };
  const expected = parseAgyModelsOutput(AGY_MODELS_TEXT);
  assert.ok(expected.length >= 15 && expected.includes('gemini-4-neon-low'));

  const seen1 = [];
  const r1 = await runGeminiActivationRound({ ...roundOpts, fetchFn: makeFetch({ seen: seen1 }) });
  assert.equal(r1.ran, true);
  assert.equal(modelsCalls.length, 1, '首轮执行一次 agy models');
  assert.equal(modelsCalls[0].bin, '/usr/local/bin/agy');
  assert.deepEqual(modelsCalls[0].args, ['models']);
  assert.deepEqual(modelsCalls[0].opts, { timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true });
  const freshClaim = { accountEpoch: 'epoch-a', modelsStatus: 'fresh', models: expected, modelsFetchedAtMs: clock };
  assert.deepEqual(seen1[0].body, freshClaim);
  assert.equal(seen1[0].contentType, 'application/json');
  assert.equal(seen1[0].auth, 'Bearer k', '带 models 时鉴权头仍在');
  const cache1 = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(cache1.fetchedAtMs, clock);
  assert.deepEqual(cache1.models, expected);
  assert.equal(statSync(stateFile).mode & 0o777, 0o600, '缓存文件 0600');
  assert.ok(!existsSync(`${stateFile}.${process.pid}.tmp`), '临时文件已 rename 清理');

  clock += 60_000; // 2h 内
  const seen2 = [];
  await runGeminiActivationRound({ ...roundOpts, fetchFn: makeFetch({ seen: seen2 }) });
  assert.equal(modelsCalls.length, 1, '2h 内不重复执行 agy models（缓存命中）');
  assert.deepEqual(seen2[0].body, freshClaim);

  clock += DEFAULT_MODELS_INTERVAL_SEC * 1000 + 1; // 超过 2h
  const seen3 = [];
  await runGeminiActivationRound({ ...roundOpts, fetchFn: makeFetch({ seen: seen3 }) });
  assert.equal(modelsCalls.length, 2, '过期后重新执行 agy models');
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).fetchedAtMs, clock, '刷新推进 fetchedAtMs');
  assert.deepEqual(seen3[0].body, { ...freshClaim, modelsFetchedAtMs: clock });
});

test('models 超 24 KiB：发 modelsOverflow（绝不截断）并限频告警，缓存不被改写', async (t) => {
  const dir = tempDir(t);
  const stateFile = join(dir, 'antigravity-models.json');
  let clock = 1_700_001_000_000;
  const bigModels = Array.from({ length: 300 }, (_, i) => `model-${i}-${'x'.repeat(100)}`);
  assert.ok(Buffer.byteLength(JSON.stringify({ models: bigModels }), 'utf8') > MODELS_PAYLOAD_MAX_BYTES, '前置：载荷确实超限');
  writeFileSync(stateFile, JSON.stringify({ fetchedAtMs: clock, models: bigModels }));
  const warnings = [];
  const execArgs = [];
  const execFileFn = (bin, args, opts, cb) => { execArgs.push(args[0]); if (args[0] === 'models') return cb(null, AGY_MODELS_TEXT); return cb(null, 'OK'); };
  const roundOpts = { bin: 'agy', url: URL_BASE, key: 'k', execFileFn, modelsStateFile: stateFile, now: () => clock, log: (level, message) => warnings.push({ level, message }) };

  const seen1 = [];
  const r1 = await runGeminiActivationRound({ ...roundOpts, fetchFn: makeFetch({ seen: seen1 }) });
  assert.equal(r1.ran, true, '超限不影响激活回合');
  const overflow = { modelsStatus: 'fresh', modelsOverflow: true, modelsFetchedAtMs: clock };
  assert.deepEqual(seen1[0].body, overflow);
  assert.equal(seen1[0].contentType, 'application/json');
  assert.equal(seen1[0].auth, 'Bearer k');
  assert.equal(warnings.length, 1, '首轮告警一次');
  assert.equal(warnings[0].level, 'error');
  assert.match(warnings[0].message, /字节上限/);
  assert.match(warnings[0].message, /不截断/);
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')).models, bigModels, '缓存保持完整（未被截断/改写）');
  assert.ok(!execArgs.includes('models'), '缓存新鲜，无需执行 agy models');

  clock += 60_000; // 同一间隔内第二轮
  const seen2 = [];
  await runGeminiActivationRound({ ...roundOpts, fetchFn: makeFetch({ seen: seen2 }) });
  assert.deepEqual(seen2[0].body, overflow);
  assert.equal(warnings.length, 1, '限频：intervalMs 内只告警一次');

  clock += DEFAULT_MODELS_INTERVAL_SEC * 1000 + 1; // 间隔过后再告警一次
  writeFileSync(stateFile, JSON.stringify({ fetchedAtMs: clock, models: bigModels })); // 刷新缓存水位，保持超限形态
  const seen3 = [];
  await runGeminiActivationRound({ ...roundOpts, fetchFn: makeFetch({ seen: seen3 }) });
  assert.deepEqual(seen3[0].body, { ...overflow, modelsFetchedAtMs: clock });
  assert.equal(warnings.length, 2, '间隔过后可再次告警');
});

test('agy models 失败：记录尝试时间并退避，保留旧缓存，激活照常', async (t) => {
  const dir = tempDir(t);
  const stateFile = join(dir, 'antigravity-models.json');
  const clock0 = 1_700_002_000_000;
  let clock = clock0;
  let modelsMode = 'ok'; // ok | error | json
  const modelsCalls = [];
  const execFileFn = (bin, args, opts, cb) => {
    if (args[0] === 'models') {
      modelsCalls.push(modelsMode);
      if (modelsMode === 'error') return cb(new Error('ETIMEDOUT'));
      return cb(null, modelsMode === 'json' ? '{"command":{"name":"usage"}}' : AGY_MODELS_TEXT);
    }
    return cb(null, 'OK');
  };
  const roundOpts = { bin: 'agy', url: URL_BASE, key: 'k', execFileFn, modelsStateFile: stateFile, now: () => clock };
  const expected = parseAgyModelsOutput(AGY_MODELS_TEXT);

  // 首轮成功：落缓存并携带 models
  const seen1 = [];
  await runGeminiActivationRound({ ...roundOpts, fetchFn: makeFetch({ seen: seen1 }) });
  assert.deepEqual(seen1[0].body, { modelsStatus: 'fresh', models: expected, modelsFetchedAtMs: clock0 });

  // 2h 后 CLI 报错：回落旧缓存（claim 仍带 models），缓存不被覆盖
  clock += DEFAULT_MODELS_INTERVAL_SEC * 1000 + 1;
  modelsMode = 'error';
  const seen2 = [];
  const r2 = await runGeminiActivationRound({ ...roundOpts, fetchFn: makeFetch({ seen: seen2 }) });
  assert.equal(r2.ran, true, '发现失败不影响激活回合');
  const staleClaim = { modelsStatus: 'stale', models: expected, modelsFetchedAtMs: clock0 };
  assert.deepEqual(seen2[0].body, staleClaim, 'CLI 错误回落旧缓存');
  const failure = { fetchedAtMs: clock0, models: expected, lastAttemptAtMs: clock, status: 'stale' };
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), failure);
  clock += MODELS_FAILURE_BACKOFF_MS - 1;
  const backedOff = [];
  await runGeminiActivationRound({ ...roundOpts, fetchFn: makeFetch({ seen: backedOff }) });
  assert.deepEqual(backedOff[0].body, staleClaim);
  assert.deepEqual(modelsCalls, ['ok', 'error']);
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), failure);

  // 解析为空（如 /usage JSON 输出）：同样回落旧缓存
  modelsMode = 'json';
  clock++;
  const seen3 = [];
  await runGeminiActivationRound({ ...roundOpts, fetchFn: makeFetch({ seen: seen3 }) });
  assert.deepEqual(seen3[0].body, staleClaim, '异常 JSON 回落旧缓存');
  assert.deepEqual(modelsCalls, ['ok', 'error', 'json']);
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), { ...failure, lastAttemptAtMs: clock });

  // 无缓存 + 失败：claim 不带模型清单，激活照常执行
  const seen4 = [];
  const emptyStateFile = join(dir, 'none.json');
  const r4 = await runGeminiActivationRound({ ...roundOpts, modelsStateFile: emptyStateFile, fetchFn: makeFetch({ seen: seen4 }) });
  assert.equal(r4.ran, true);
  assert.equal(r4.ok, true);
  assert.deepEqual(seen4[0].body, { modelsStatus: 'unavailable' });
  assert.deepEqual(JSON.parse(readFileSync(emptyStateFile, 'utf8')),
    { fetchedAtMs: null, lastAttemptAtMs: clock, models: [], status: 'unavailable' });
  assert.equal(await readCachedAntigravityModels({ ...roundOpts, stateFile: emptyStateFile }), null);
  assert.deepEqual(modelsCalls, ['ok', 'error', 'json', 'json']);
});

test('catalog status and epoch invalidate the cache without waiting for TTL or failure backoff', async (t) => {
  const stateFile = join(tempDir(t), 'antigravity-models.json');
  let clock = 1_000_000;
  let output = AGY_MODELS_TEXT;
  let calls = 0;
  const execFileFn = (bin, args, opts, cb) => { calls++; cb(output instanceof Error ? output : null, output); };
  const deps = { bin: 'agy', execFileFn, stateFile, intervalMs: 60_000, now: () => clock };
  const read = (accountEpoch, invalidate) => readCachedAntigravityModelsWithStatus({ ...deps, accountEpoch, invalidate });
  const models = parseAgyModelsOutput(AGY_MODELS_TEXT);

  const fetchedAtMs = clock;
  assert.deepEqual(await read('epoch-a'), { models, status: 'fresh', fetchedAtMs });
  clock += 60_000;
  output = new Error('timed out');
  assert.deepEqual(await read('epoch-a'), { models, status: 'stale', fetchedAtMs });
  assert.deepEqual(await read('epoch-b'), { models: [], status: 'unavailable' });
  assert.equal(calls, 3, 'new epoch bypasses failure backoff');
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).accountEpoch, 'epoch-b');

  output = '[]';
  assert.deepEqual(await read('epoch-b', true), { models: [], status: 'empty', fetchedAtMs: clock });
  assert.deepEqual(await read('epoch-b'), { models: [], status: 'empty', fetchedAtMs: clock });
  assert.equal(calls, 4);
});

test('fetchAntigravityModels：解析 fixtures 输出；JSON/空输出 → 空数组；CLI 错误拒绝', async () => {
  const ok = await fetchAntigravityModels({ bin: 'agy', execFileFn: (b, a, o, cb) => cb(null, AGY_MODELS_TEXT) });
  assert.deepEqual(ok, parseAgyModelsOutput(AGY_MODELS_TEXT));
  assert.deepEqual(await fetchAntigravityModels({ bin: 'agy', execFileFn: (b, a, o, cb) => cb(null, '{"command":{}}') }), [], 'JSON 输出不是模型列表');
  assert.deepEqual(await fetchAntigravityModels({ bin: 'agy', execFileFn: (b, a, o, cb) => cb(null, '   ') }), [], '空输出');
  assert.deepEqual(await fetchAntigravityModels({ bin: 'agy', execFileFn: (b, a, o, cb) => cb(null, null) }), [], '非字符串输出容错');
  await assert.rejects(fetchAntigravityModels({ bin: 'agy', execFileFn: (b, a, o, cb) => cb(new Error('boom')) }), /boom/);
  const seenTimeout = await fetchAntigravityModels({ bin: 'agy', timeoutMs: 4321, execFileFn: (b, a, o, cb) => { assert.equal(o.timeout, 4321); assert.equal(o.maxBuffer, 1024 * 1024); assert.equal(o.windowsHide, true); cb(null, ''); } });
  assert.deepEqual(seenTimeout, []);
});

test('readCachedAntigravityModels：无 execFileFn → null；损坏缓存重新发现；无 stateFile 只取不落；时钟倒退视为过期', async (t) => {
  const dir = tempDir(t);
  assert.equal(await readCachedAntigravityModels({ bin: 'agy', execFileFn: null, stateFile: join(dir, 'x.json') }), null);
  const execOk = (calls) => (b, a, o, cb) => { calls.push(1); cb(null, AGY_MODELS_TEXT); };
  const expected = parseAgyModelsOutput(AGY_MODELS_TEXT);

  const stateFile = join(dir, 'corrupt.json');
  writeFileSync(stateFile, '{not json');
  let calls = [];
  const models = await readCachedAntigravityModels({ bin: 'agy', stateFile, execFileFn: execOk(calls) });
  assert.equal(calls.length, 1, '损坏缓存触发重新发现');
  assert.deepEqual(models, expected);
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')).models, expected, '重写为合法缓存');

  calls = [];
  const fresh = await readCachedAntigravityModels({ bin: 'agy', execFileFn: execOk(calls) });
  assert.equal(calls.length, 1, '无 stateFile：不缓存，每次都发现');
  assert.deepEqual(fresh, expected);

  const future = join(dir, 'future.json');
  writeFileSync(future, JSON.stringify({ fetchedAtMs: 10_000_000_000_000, models: ['stale-model'] }));
  calls = [];
  const refetched = await readCachedAntigravityModels({ bin: 'agy', stateFile: future, now: () => 1_000, execFileFn: execOk(calls) });
  assert.equal(calls.length, 1, '缓存时间在未来（时钟倒退）→ 视为过期重新发现');
  assert.deepEqual(refetched, expected);
  assert.deepEqual(JSON.parse(readFileSync(future, 'utf8')).models, expected, '过期缓存被刷新结果覆盖');
});
