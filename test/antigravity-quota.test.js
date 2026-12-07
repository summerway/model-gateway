// antigravity-quota.test.js — Gemini 订阅额度快照：官方 CLI /usage 解析 → 采集器节流推送 →
// 接收端校验 → ObservedQuotaStore → /internal/dashboard 卡片（与 GPT/Claude 同构 5h/周进度条）。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { fetchAntigravityQuota, findAntigravityLogin, maskAccount, parseAntigravityUsage, validateAntigravityQuota } from '../src/monitor/antigravity-local.js';
import { syncObservedQuota } from '../src/monitor/observed-push.js';
import { ObservedQuotaStore } from '../src/monitor/observed-quota.js';
import { buildDashboardData } from '../src/ops/dashboard-data.js';
import { createRequestHandler } from '../src/gateway/router.js';
import { createMonitorRoutes } from '../src/monitor/internal-routes.js';
import { validateConfig } from '../src/config.js';
import { EventLog } from '../src/events.js';
import { ModelInbox } from '../src/ops/model-inbox.js';
import { UsageLog } from '../src/monitor/store.js';
import { runCollect } from '../src/collect/index.js';
import { keychainModified } from '../src/collect/keychain.js';
import { checkSshLoginMismatch } from '../src/collect/ssh-alert.js';

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/antigravity-usage.json', import.meta.url), 'utf8'));
// MG62：周额度用尽的实测形态 —— Gemini 组 5h 桶 disabled + remaining_fraction 仍是旧值 0.16；
// 次级组 5h 桶 disabled 且无 remaining_fraction
const FIXTURE_DISABLED = JSON.parse(readFileSync(new URL('./fixtures/antigravity-usage-disabled.json', import.meta.url), 'utf8'));
const tempDir = (t) => { const d = mkdtempSync(join(tmpdir(), 'ag-quota-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const GEMINI = { id: 'gemini', driver: 'gemini', type: 'gemini', monitor: true, displayName: 'Gemini', badge: 'Google AI Pro', models: [], modelDefs: {}, visionRouting: {}, fallbackModelMap: {} };

test('parseAntigravityUsage：Gemini 组为主窗口，第三方组进 groups；1970 重置 = 窗口未开始', () => {
  const q = parseAntigravityUsage(FIXTURE);
  assert.deepEqual(q.fiveHour, { usedPercent: 0, resetsAt: '2026-11-26T10:39:45.000Z' });
  assert.deepEqual(q.weekly, { usedPercent: 6, resetsAt: '2026-12-02T14:50:01.000Z' });
  assert.deepEqual(q.groups, [{ name: 'Claude and GPT models', fiveHour: { usedPercent: 50, resetsAt: null }, weekly: { usedPercent: 0, resetsAt: null } }]);
});

test('parseAntigravityUsage：形态容错 —— 不认识的桶跳过，无 Gemini 组 / 非 usage 命令返回 null', () => {
  assert.equal(parseAntigravityUsage(null), null);
  assert.equal(parseAntigravityUsage({ command: { name: 'help', data: FIXTURE.command.data } }), null);
  const odd = structuredClone(FIXTURE);
  odd.command.data.groups[0].buckets = [
    { id: 'gemini-5h', window: '5h', remaining_fraction: 1.5, reset_time: 'x' }, // 越界 → 跳过
    { id: 'gemini-monthly', window: 'monthly', remaining_fraction: 0.2 }, // 未知窗口 → 跳过
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.25, reset_time: 'not-a-date' },
  ];
  const q = parseAntigravityUsage(odd);
  assert.equal(q.fiveHour, null);
  assert.deepEqual(q.weekly, { usedPercent: 75, resetsAt: null });
  const noGemini = structuredClone(FIXTURE);
  noGemini.command.data.groups = noGemini.command.data.groups.slice(1);
  assert.equal(parseAntigravityUsage(noGemini), null);
});

test('parseAntigravityUsage：disabled 5h 桶 —— 旧 fraction 照算百分比，缺失则 usedPercent null，都标 disabled', () => {
  const q = parseAntigravityUsage(FIXTURE_DISABLED);
  assert.deepEqual(q.fiveHour, { usedPercent: 84, resetsAt: '2026-11-26T10:39:45.000Z', disabled: true });
  assert.deepEqual(q.weekly, { usedPercent: 100, resetsAt: '2026-12-02T14:50:01.000Z' });
  assert.equal('disabled' in q.weekly, false, '非 disabled 桶不新增 disabled 字段');
  assert.deepEqual(q.groups, [{ name: 'Claude and GPT models', fiveHour: { usedPercent: null, resetsAt: null, disabled: true }, weekly: { usedPercent: 0, resetsAt: null } }]);
});

test('fetchAntigravityQuota：只跑官方 CLI /usage（不读 token），非 JSON / 失败抛错', async () => {
  let call;
  const ok = (bin, args, opts, cb) => { call = { bin, args, opts }; cb(null, JSON.stringify(FIXTURE)); };
  const q = await fetchAntigravityQuota({ bin: '/x/agy', execFileFn: ok, logFile: '/dev/null' });
  assert.equal(q.weekly.usedPercent, 6);
  assert.deepEqual(call.args.slice(0, 4), ['-p', '/usage', '--output-format', 'json']);
  assert.ok(call.args.includes('--log-file'));
  assert.equal(call.opts.timeout, 30000);
  await assert.rejects(fetchAntigravityQuota({ bin: 'agy', execFileFn: (b, a, o, cb) => cb(null, 'oops') }), /不是 JSON/);
  await assert.rejects(fetchAntigravityQuota({ bin: 'agy', execFileFn: (b, a, o, cb) => cb(new Error('ETIMEDOUT')) }), /ETIMEDOUT/);
});

test('validateAntigravityQuota：接收端白名单字段，非法形状拒收', () => {
  const now = Date.parse('2026-11-26T06:00:00Z');
  const quota = parseAntigravityUsage(FIXTURE);
  const ok = validateAntigravityQuota({ quota: { ...quota, extra: 'x' }, fetchedAt: '2026-11-26T06:00:00Z' }, now);
  assert.deepEqual(Object.keys(ok).sort(), ['fetchedAt', 'fiveHour', 'groups', 'weekly']);
  const bad = [
    { quota: { fiveHour: { usedPercent: 101, resetsAt: null } }, fetchedAt: '2026-11-26T06:00:00Z' },
    { quota: { fiveHour: null, weekly: null }, fetchedAt: '2026-11-26T06:00:00Z' },
    { quota, fetchedAt: '2026-11-27T06:00:00Z' }, // 未来时间
    { quota: { ...quota, groups: [{ name: '<b>\n', fiveHour: null, weekly: null }] }, fetchedAt: '2026-11-26T06:00:00Z' },
  ];
  for (const body of bad) assert.throws(() => validateAntigravityQuota(body, now), /无效额度快照/);
});

test('quota validation and storage fence older account epochs', () => {
  const now = Date.parse('2026-11-26T06:15:00Z');
  const body = { quota: parseAntigravityUsage(FIXTURE), fetchedAt: new Date(now).toISOString() };
  const before = validateAntigravityQuota({ ...body, quota: { ...body.quota, accountEpoch: 'epoch.a:1' } }, now);
  assert.equal(before.accountEpoch, 'epoch.a:1');
  for (const accountEpoch of ['someone@example.com', '', null, 1, 'a'.repeat(65)]) {
    assert.throws(() => validateAntigravityQuota({ ...body, accountEpoch }, now), /无效额度快照/);
  }
  const store = new ObservedQuotaStore({ now: () => now });
  assert.equal(store.set('gemini', before), true);
  const after = validateAntigravityQuota({ ...body, accountEpoch: 'epoch-b', fetchedAt: new Date(now + 1).toISOString() }, now);
  assert.equal(store.set('gemini', after), true);
  assert.equal(store.set('gemini', before), false);
  assert.equal(store.set('gemini', { ...before, fetchedAt: after.fetchedAt }), false);
  assert.equal(store.latest('gemini').accountEpoch, 'epoch-b');
  assert.equal(store.snapshot().gemini.accountEpoch, 'epoch-b');
});

test('quota catalog is sanitized, epoch-bound and ordered by discovery time', () => {
  const now = Date.parse('2026-11-26T06:15:00Z');
  const quota = parseAntigravityUsage(FIXTURE);
  const bodyAt = (ms, accountEpoch) => ({ quota, fetchedAt: new Date(ms).toISOString(), accountEpoch });
  const body = bodyAt(now, 'epoch-a');
  const newer = { status: 'empty', models: [], fetchedAtMs: now, accountEpoch: 'epoch-a' };
  const older = { status: 'fresh', models: ['gemini-old'], fetchedAtMs: now - 1, accountEpoch: 'epoch-a' };
  const snap = validateAntigravityQuota({ ...body, quota: { ...quota, modelsCatalog: { ...newer, ignored: true } } }, now);
  assert.deepEqual(snap.modelsCatalog, newer);
  for (const modelsCatalog of [null, [], { ...newer, status: 'unknown' }, { ...newer, models: [''] },
    { ...newer, models: ['x'.repeat(129)] }, { ...newer, models: Array(201).fill('gemini-old') },
    { ...newer, fetchedAtMs: -1 }, { ...newer, fetchedAtMs: now + 300_001 },
    { ...newer, fetchedAtMs: Infinity }, { ...newer, accountEpoch: 'epoch-b' }, { ...newer, accountEpoch: 'raw@example.com' }]) {
    assert.throws(() => validateAntigravityQuota({ ...body, modelsCatalog }, now), /无效额度快照/);
  }
  const store = new ObservedQuotaStore({ now: () => now });
  assert.equal(store.set('gemini', snap), true);
  assert.equal(store.set('gemini', validateAntigravityQuota({ ...bodyAt(now + 1, 'epoch-a'), modelsCatalog: older }, now)), true);
  assert.deepEqual(store.latest('gemini').modelsCatalog, newer);
  assert.deepEqual(store.snapshot().gemini.modelsCatalog, newer);
  assert.equal(store.set('gemini', validateAntigravityQuota(bodyAt(now + 2), now)), false);
  assert.equal(store.latest('gemini').accountEpoch, 'epoch-a');
  assert.equal(store.set('gemini', validateAntigravityQuota(bodyAt(now + 3, 'epoch-b'), now)), true);
  assert.equal(store.latest('gemini').modelsCatalog, null);
  assert.equal(store.snapshot().gemini.modelsCatalog, null);

  const legacy = new ObservedQuotaStore({ now: () => now });
  assert.equal(legacy.set('gemini', validateAntigravityQuota(bodyAt(now), now)), true);
  assert.equal(legacy.set('gemini', validateAntigravityQuota(bodyAt(now + 1), now)), true);
  assert.equal(legacy.latest('gemini').accountEpoch, null);
});

test('syncObservedQuota discovers and posts a catalog only once quota has established the epoch', async (t) => {
  const stateFile = join(tempDir(t), 'quota.json');
  const now = Date.parse('2026-11-26T06:15:00Z');
  const catalog = { status: 'fresh', models: ['gemini-current'], fetchedAtMs: now - 10 };
  const calls = [];
  const result = await syncObservedQuota({ source: 'antigravity', stateFile, url: 'https://gw.example', key: 'test', now: () => now,
    fetchQuota: async () => { calls.push('quota'); return parseAntigravityUsage(FIXTURE); },
    fetchModelsCatalog: async (identity) => { calls.push(identity); return catalog; },
    fetchFn: async (url, init) => { calls.push({ path: url.pathname, body: JSON.parse(init.body) }); return Response.json({ ok: true }); },
  });
  assert.equal(calls[0], 'quota');
  assert.deepEqual(calls[1], { accountEpoch: result.accountEpoch, accountChanged: false });
  assert.equal(calls[2].path, '/internal/usage/quota');
  assert.equal(calls[2].body.accountEpoch, result.accountEpoch);
  assert.deepEqual(calls[2].body.modelsCatalog, { ...catalog, accountEpoch: result.accountEpoch });
});

test('validateAntigravityQuota：disabled tier 接收并透传；disabled 非 true / 非 disabled 的 usedPercent null 拒收', () => {
  const now = Date.parse('2026-11-26T06:00:00Z');
  const quota = parseAntigravityUsage(FIXTURE_DISABLED);
  const ok = validateAntigravityQuota({ quota, fetchedAt: '2026-11-26T06:00:00Z' }, now);
  assert.deepEqual(ok.fiveHour, { usedPercent: 84, resetsAt: '2026-11-26T10:39:45.000Z', disabled: true });
  assert.deepEqual(ok.groups[0].fiveHour, { usedPercent: null, resetsAt: null, disabled: true }, 'fraction 缺失的 disabled 桶（usedPercent null）透传');
  assert.equal(ok.weekly.disabled, undefined, '非 disabled tier 不新增 disabled 字段');
  assert.throws(() => validateAntigravityQuota({ quota: { ...quota, fiveHour: { ...quota.fiveHour, disabled: 'yes' } }, fetchedAt: '2026-11-26T06:00:00Z' }, now), /无效额度快照/);
  assert.throws(() => validateAntigravityQuota({ quota: { ...quota, weekly: { usedPercent: null, resetsAt: null } }, fetchedAt: '2026-11-26T06:00:00Z' }, now), /无效额度快照/);
});

test('buildDashboardData：gemini 卡 disabled 桶贯通到看板 tiers（usedPercent null 也不丢）', () => {
  const store = new ObservedQuotaStore();
  store.set('gemini', validateAntigravityQuota({ quota: parseAntigravityUsage(FIXTURE_DISABLED), fetchedAt: new Date().toISOString() }));
  const dash = buildDashboardData({ catalog: { providers: [GEMINI] }, events: new EventLog(10), quotaStore: { snapshot: () => ({}), probeIds: () => [] }, observedQuota: store });
  const gm = dash.providers[0];
  assert.equal(gm.quotaKind, 'tiers');
  assert.equal(gm.quota.fiveHour.disabled, true);
  assert.deepEqual(gm.quota.fiveHour, { usedPercent: 84, resetsAt: '2026-11-26T10:39:45.000Z', disabled: true });
  assert.deepEqual(gm.quota.groups[0].fiveHour, { usedPercent: null, resetsAt: null, disabled: true });
  assert.deepEqual(gm.quota.weekly, { usedPercent: 100, resetsAt: '2026-12-02T14:50:01.000Z' });
});

test('console 渲染：disabled 5h 桶显示「不适用」文案不画进度条；芯片不按 disabled 桶判定', () => {
  const html = readFileSync(new URL('../src/dashboard/console.html', import.meta.url), 'utf8');
  const block = html.split('<script>').slice(1).map(s => s.split('</script>')[0]).find(s => s.includes('quotaCard'));
  const defs = block.slice(0, block.indexOf("document.addEventListener('change'"));
  const sandbox = { matchMedia: () => ({ matches: false }), document: { querySelector: () => null, querySelectorAll: () => [], getElementById: () => ({ innerHTML: '' }), addEventListener() {}, documentElement: { classList: { toggle() {} } } } };
  const { quotaCard } = runInNewContext(defs + "\nS = { features: {}, dayClient: [] };\n({ quotaCard })", sandbox);
  const base = { id: 'gemini', type: 'gemini', name: 'Gemini', plan: 'Pro' };
  const quota = { fiveHour: { usedPercent: 84, resetsAt: '2026-11-26T10:39:45.000Z', disabled: true }, weekly: { usedPercent: 100, resetsAt: null },
    groups: [{ name: 'Claude and GPT models', fiveHour: { usedPercent: null, resetsAt: null, disabled: true }, weekly: { usedPercent: 0, resetsAt: null } }] };
  const card = quotaCard({ ...base, quota });
  assert.match(card, /5 小时额度 · 周额度用尽，5 小时不适用/, '周额度用尽时的 5h 桶文案');
  assert.match(card, /data-to="100"/, '周额度进度条照常');
  assert.doesNotMatch(card, /data-to="84"/, 'disabled 桶不画进度条');
  assert.match(card, /Claude and GPT models · 5 小时 不适用 · 本周 0%/, '次级组摘要显示不适用');
  assert.match(card, /待重置/, '芯片按周额度 100% 判定');
  // 周额度未用尽 → 文案只有「不适用」；disabled 桶的旧 usedPercent（95）不计入芯片判定
  const partial = quotaCard({ ...base, quota: { fiveHour: { usedPercent: 95, resetsAt: null, disabled: true }, weekly: { usedPercent: 20, resetsAt: null } } });
  assert.match(partial, /5 小时额度 · 不适用/);
  assert.match(partial, /data-to="20"/);
  assert.match(partial, /正常/);
  assert.doesNotMatch(partial, /即将用尽/);
});

test('账号归属：本次查询日志 → 脱敏账号（日志用后即删）；接收端拒收明文邮箱', async (t) => {
  const accountLogFile = join(tempDir(t), 'agy.log');
  const line = (time, email) => `I1130 ${time}.131471     585 server_oauth.go:221] applyAuthResult: email=${email}, authMethod=consumer, quotaProject=\n`;
  const q = await fetchAntigravityQuota({ bin: 'agy', accountLogFile, execFileFn: (b, args, o, cb) => {
    assert.equal(args[args.indexOf('--log-file') + 1], accountLogFile);
    writeFileSync(accountLogFile, line('23:27:08', 'old.person@gmail.com') + line('23:32:02', 'newaccount@gmail.com'));
    cb(null, JSON.stringify(FIXTURE));
  } });
  assert.equal(q.account, 'new***nt@gmail.com');
  assert.equal(existsSync(accountLogFile), false);
  const now = Date.now(), fetchedAt = new Date(now).toISOString();
  assert.equal(validateAntigravityQuota({ quota: q, fetchedAt }, now).account, q.account);
  assert.throws(() => validateAntigravityQuota({ quota: { ...q, account: 'newaccount@gmail.com' }, fetchedAt }, now), /无效额度快照/);
  const store = new ObservedQuotaStore();
  store.set('gemini', validateAntigravityQuota({ quota: q, fetchedAt }, now));
  const dash = buildDashboardData({ catalog: { providers: [GEMINI] }, events: new EventLog(10), quotaStore: { snapshot: () => ({}), probeIds: () => [] }, observedQuota: store });
  assert.equal(dash.providers[0].quota.account, q.account);
});

test('换号检测：上次尝试之后出现其他账号登录 → 绕过间隔重采一次', async (t) => {
  const dir = tempDir(t);
  const logDir = join(dir, 'log'); mkdirSync(logDir);
  let clock = new Date(2026, 10, 30, 23, 20, 0).getTime(), account = 'old***on@gmail.com', runs = 0;
  const login = (name, time, email) => writeFileSync(join(logDir, name), `I1130 ${time}.000001 1 server_oauth.go:221] applyAuthResult: email=${email}, authMethod=consumer\n`);
  const opts = {
    source: 'antigravity', url: 'https://gw.example', key: 'k', stateFile: join(dir, 'q.json'), now: () => clock,
    detectLogin: () => findAntigravityLogin(logDir, 0, clock),
    fetchQuota: async () => { runs++; return { ...parseAntigravityUsage(FIXTURE), account }; },
    fetchFn: async () => ({ ok: true }),
  };
  login('cli-a.log', '23:19:00', 'old.person@gmail.com');
  await syncObservedQuota(opts);
  clock += 5 * 60000;
  assert.equal(await syncObservedQuota(opts), null, '同账号/旧事件不触发');
  login('cli-b.log', '23:24:00', 'newaccount@gmail.com');
  account = 'new***nt@gmail.com';
  assert.equal((await syncObservedQuota(opts)).account, account);
  clock += 5 * 60000;
  assert.equal(await syncObservedQuota(opts), null, '同一登录事件只触发一次');
  assert.equal(runs, 2);
});

test('换号检测边界：SSH 文件存储日志不触发；重采失败下轮补采；日志缺账号不清空；非法邮箱不脱敏', async (t) => {
  const dir = tempDir(t);
  const logDir = join(dir, 'log'); mkdirSync(logDir);
  let clock = new Date(2026, 10, 30, 23, 20, 0).getTime(), runs = 0, fail = false;
  const line = (time, email) => `I1130 ${time}.000001 1 server_oauth.go:221] applyAuthResult: email=${email}, authMethod=consumer\n`;
  const opts = {
    source: 'antigravity', url: 'https://gw.example', key: 'k', stateFile: join(dir, 'q.json'), now: () => clock,
    detectLogin: (since) => findAntigravityLogin(logDir, 0, clock),
    fetchQuota: async () => { runs++; if (fail) throw new Error('agy 超时'); return { ...parseAntigravityUsage(FIXTURE), account: runs === 1 ? 'old***on@gmail.com' : undefined }; },
    fetchFn: async () => ({ ok: true }),
  };
  await syncObservedQuota(opts);
  clock += 5 * 60000;
  writeFileSync(join(logDir, 'cli-ssh.log'), 'I1130 23:24:00.000001 1 composite_token_storage.go:176] Using file-based token storage because SSH session detected\n' + line('23:24:01', 'sshaccount@gmail.com'));
  assert.equal(await syncObservedQuota(opts), null, 'SSH 会话登录不触发重采（交给告警）');
  writeFileSync(join(logDir, 'cli-local.log'), line('23:25:00', 'newaccount@gmail.com'));
  fail = true;
  await assert.rejects(syncObservedQuota(opts), /agy 超时/);
  clock += 5 * 60000;
  fail = false;
  const q = await syncObservedQuota(opts);
  assert.ok(q, '换号重采失败后下一轮补采');
  assert.equal(JSON.parse(readFileSync(opts.stateFile, 'utf8')).account, 'new***nt@gmail.com', '日志缺账号时取登录事件账号');
  assert.equal(runs, 3);
  for (const bad of ['', 'invalid', 'a@b@c', '@x.com', null, undefined]) assert.equal(maskAccount(bad), null);
});

test('findAntigravityLogin storage 过滤：默认跳过 SSH 日志；storage:file 只看 SSH 日志', async (t) => {
  const dir = tempDir(t);
  const logDir = join(dir, 'log'); mkdirSync(logDir);
  const now = new Date(2026, 10, 30, 23, 30, 0).getTime();
  writeFileSync(join(logDir, 'cli-ssh.log'),
    'I1130 23:24:00.000001 1 composite_token_storage.go:176] Using file-based token storage because SSH session detected\n' +
    'I1130 23:24:01.000001 1 server_oauth.go:221] applyAuthResult: email=sshaccount@gmail.com, authMethod=consumer\n');
  writeFileSync(join(logDir, 'cli-local.log'), 'I1130 23:25:00.000001 1 server_oauth.go:221] applyAuthResult: email=newaccount@gmail.com, authMethod=consumer\n');
  assert.equal(findAntigravityLogin(logDir, 0, now).account, 'new***nt@gmail.com', '默认（keychain）跳过 SSH 日志');
  assert.equal(findAntigravityLogin(logDir, 0, now, { storage: 'keychain' }).account, 'new***nt@gmail.com', '显式 keychain 行为同默认');
  assert.equal(findAntigravityLogin(logDir, 0, now, { storage: 'file' }).account, 'ssh***nt@gmail.com', 'storage:file 只看 SSH 日志');
  assert.equal(findAntigravityLogin(logDir, Date.now() + 1, now, { storage: 'file' }), null, 'mtime 水位照常生效');
});

test('checkSshLoginMismatch：账号相同 / SSH 登录早于本机快照 / 缺账号或缺快照时刻 → null', async (t) => {
  const dir = tempDir(t);
  const stateFile = join(dir, 'ssh-alert.json');
  const ssh = (account, at) => ({ account, at });
  const local = { localAccount: 'old***on@gmail.com', localSnapshotAt: 1_000_000 };
  const calls = [];
  const fetchFn = async (url, req) => { calls.push({ url, req }); return { ok: true }; };
  const args = { ...local, stateFile, barkUrl: 'https://bark.example/devkey', fetchFn };
  assert.equal(await checkSshLoginMismatch({ ...args, sshLogin: ssh('old***on@gmail.com', 2_000_000) }), null, '账号相同 → null');
  assert.equal(await checkSshLoginMismatch({ ...args, sshLogin: ssh('new***nt@gmail.com', 1_000_000) }), null, 'SSH 登录不晚于本机快照 → null');
  assert.equal(await checkSshLoginMismatch({ ...args, sshLogin: ssh('new***nt@gmail.com', 2_000_000), localSnapshotAt: undefined }), null, '快照时刻缺失 → null');
  assert.equal(await checkSshLoginMismatch({ ...args, sshLogin: null }), null, '无 SSH 登录 → null');
  assert.equal(await checkSshLoginMismatch({ ...args, sshLogin: ssh('new***nt@gmail.com', 2_000_000), localAccount: null }), null, '无本机账号 → null');
  assert.equal(calls.length, 0, '无需告警时不推送');
  assert.equal(existsSync(stateFile), false);
});

test('checkSshLoginMismatch：不一致 → 推一次 Bark（脱敏账号、固定标题）；同一事件第二次 null；无 barkUrl 仍写去重', async (t) => {
  const dir = tempDir(t);
  const stateFile = join(dir, 'ssh-alert.json');
  const calls = [];
  const fetchFn = async (url, req) => { calls.push({ url: url.href ?? url, body: JSON.parse(req.body) }); return { ok: true }; };
  const args = { sshLogin: { account: 'new***nt@gmail.com', at: 2_000_000 }, localAccount: 'old***on@gmail.com', localSnapshotAt: 1_000_000, stateFile, barkUrl: 'https://bark.example/devkey', fetchFn };
  const message = await checkSshLoginMismatch(args);
  assert.equal(message, 'SSH 会话登录了 new***nt@gmail.com，本机会话仍是 old***on@gmail.com；请在本机终端运行 agy 执行 /logout 后重新登录');
  assert.equal(calls.length, 1, '推送一次');
  assert.equal(calls[0].url, 'https://bark.example/devkey');
  assert.deepEqual([calls[0].body.title, calls[0].body.group], ['Antigravity 账号未同步', 'model-gateway']);
  assert.equal(calls[0].body.body, message);
  assert.doesNotMatch(calls[0].body.body, /newaccount|old\.person/, '只出现脱敏账号');
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).lastKey, 'new***nt@gmail.com|old***on@gmail.com|2000000');
  assert.equal((statSync(stateFile).mode & 0o777), 0o600, '状态文件 0600');
  assert.equal(await checkSshLoginMismatch(args), null, '同一事件第二次 → null');
  assert.equal(calls.length, 1, '不再推送');
  // 无 barkUrl：仍返回文案并写去重键
  const quiet = await checkSshLoginMismatch({ ...args, sshLogin: { account: 'other***le@gmail.com', at: 3_000_000 }, barkUrl: undefined });
  assert.equal(quiet, 'SSH 会话登录了 other***le@gmail.com，本机会话仍是 old***on@gmail.com；请在本机终端运行 agy 执行 /logout 后重新登录');
  assert.equal(calls.length, 1, '未配置地址时不推送');
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).lastKey, 'other***le@gmail.com|old***on@gmail.com|3000000');
});

test('checkSshLoginMismatch：Bark 失败（抛错或非 2xx）→ 错误不含 URL、不写去重键；下一轮重试成功才写', async (t) => {
  const dir = tempDir(t);
  const stateFile = join(dir, 'ssh-alert.json');
  let mode = 'throw';
  const fetchFn = async () => {
    if (mode === 'throw') throw new Error(`fetch failed: https://bark.example/DEVKEY123`);
    if (mode === '500') return { ok: false, status: 500 };
    return { ok: true };
  };
  const args = { sshLogin: { account: 'new***nt@gmail.com', at: 2_000_000 }, localAccount: 'old***on@gmail.com', localSnapshotAt: 1_000_000, stateFile, barkUrl: 'https://bark.example/DEVKEY123', fetchFn };
  await assert.rejects(checkSshLoginMismatch(args), (error) => error.message === 'Bark 推送失败' && !error.message.includes('DEVKEY123'), '抛错 → 干净错误信息');
  assert.equal(existsSync(stateFile), false, '失败不写去重键');
  mode = '500';
  await assert.rejects(checkSshLoginMismatch(args), /Bark 推送失败/, '非 2xx 同样抛错');
  assert.equal(existsSync(stateFile), false, '失败不写去重键');
  mode = 'ok';
  assert.ok(await checkSshLoginMismatch(args), '下一轮重试成功');
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).lastKey, 'new***nt@gmail.com|old***on@gmail.com|2000000', '成功后才写去重键');
  mode = 'throw';
  assert.equal(await checkSshLoginMismatch(args), null, '已去重的事件不再重推');
});

test('keychainModified：读 mdat 属性（绝不 -g/-w 取密码）；非 darwin / 条目不存在 / 解析失败 → null', () => {
  const sample = 'keychain: "/Users/x/Library/Keychains/login.keychain-db"\nclass: "genp"\nattributes:\n' +
    '    "acct"<blob>="antigravity"\n    "mdat"<timedate>=0x32303236313133303232323830315A00  "20261130222801Z\\000"\n    "svce"<blob>="gemini"\n';
  const calls = [];
  assert.equal(keychainModified({ service: 'gemini', account: 'antigravity', platform: 'darwin', execFileSyncFn: (bin, args, opts) => {
    calls.push({ bin, args, opts });
    return sample;
  } }), '20261130222801Z');
  assert.equal(calls[0].bin, '/usr/bin/security');
  assert.deepEqual(calls[0].args, ['find-generic-password', '-s', 'gemini', '-a', 'antigravity']);
  assert.ok(!calls[0].args.includes('-g') && !calls[0].args.includes('-w'), '只读属性，参数绝不含 -g/-w');
  assert.deepEqual(calls[0].opts.stdio, ['ignore', 'pipe', 'ignore']);
  assert.equal(calls[0].opts.timeout, 5000);
  assert.equal(keychainModified({ service: 'gemini', account: 'antigravity', platform: 'darwin', execFileSyncFn: () => { throw Object.assign(new Error('security: SecKeychainSearchCopyNext'), { status: 44 }); } }), null, '条目不存在（退出码 44）→ null');
  assert.equal(keychainModified({ service: 'gemini', account: 'antigravity', platform: 'darwin', execFileSyncFn: () => 'keychain: 没有属性' }), null, '解析失败 → null');
  assert.equal(keychainModified({ service: 'gemini', account: 'antigravity', platform: 'linux', execFileSyncFn: () => { throw new Error('不应调用'); } }), null, '非 darwin → null 且不调用');
});

test('钥匙串换号信号：mdat 变化绕过间隔立即重采（onTrigger keychain）；跑完后的值才落基线；失败下轮补采', async (t) => {
  const dir = tempDir(t);
  let clock = 1_000_000, runs = 0, fail = false, refresh = false;
  let stamp = '20261130220000Z', postRun = null; // postRun：agy 跑 /usage 自刷新 token 后钥匙串的新 mdat
  const triggers = [];
  const opts = {
    source: 'antigravity', url: 'https://gw.example', key: 'k', stateFile: join(dir, 'q.json'), intervalMs: 900000, now: () => clock,
    keychainStamp: () => postRun ?? stamp,
    onTrigger: (reason) => triggers.push(reason),
    fetchQuota: async () => {
      runs++;
      if (fail) throw new Error('agy 超时');
      if (refresh) postRun = '20261130230000Z';
      return { ...parseAntigravityUsage(FIXTURE), account: refresh ? 'new***on@gmail.com' : 'old***on@gmail.com' };
    },
    fetchFn: async () => ({ ok: true }),
  };
  await syncObservedQuota(opts); // 首轮
  assert.deepEqual(triggers, [], '首轮只落基线不触发');
  assert.equal(JSON.parse(readFileSync(opts.stateFile, 'utf8')).keychainStamp, '20261130220000Z');
  clock += 60000;
  assert.equal(await syncObservedQuota(opts), null, '间隔内 mdat 未变 → 跳过');
  clock += 60000;
  stamp = '20261130222801Z'; refresh = true; // 换号改写钥匙串；跑 /usage 时 agy 自刷新再改写一次
  assert.equal((await syncObservedQuota(opts)).weekly.usedPercent, 6, 'mdat 变化 → 绕过间隔立即重采');
  assert.deepEqual(triggers, ['keychain']);
  assert.equal(JSON.parse(readFileSync(opts.stateFile, 'utf8')).keychainStamp, '20261130230000Z', '基线取跑完 /usage 之后的 mdat');
  stamp = '20261130230000Z'; postRun = null;
  clock += 60000;
  assert.equal(await syncObservedQuota(opts), null, '跑完后的 mdat 已落基线 → 下一轮不再触发');
  assert.equal(runs, 2);
  stamp = '20261201000000Z'; fail = true;
  clock += 60000;
  await assert.rejects(syncObservedQuota(opts), /agy 超时/);
  assert.equal(JSON.parse(readFileSync(opts.stateFile, 'utf8')).keychainStamp, '20261130230000Z', '失败不更新基线');
  clock += 10000; fail = false;
  assert.equal(await syncObservedQuota(opts), null, '触发型重采失败后退避 60s（积压追赶循环不反复重启 agy）');
  clock += 60000;
  assert.ok(await syncObservedQuota(opts), '下一轮仍判定为变化并补采');
  assert.deepEqual(triggers, ['keychain', 'keychain', 'keychain'], '每个触发轮各上报一次（失败轮也触发了重采）');
  assert.equal(runs, 4);
});

test('F-17：飞行中钥匙串换号（fetchQuota 与 models 抓取之间）→ 不带混合目录、不推进基线、identityShifted，下一轮立即重采', async (t) => {
  const stateFile = join(tempDir(t), 'quota.json');
  let clock = 1_000_000;
  let stamp = '20261130220000Z';
  let flipMidFlight = false; // 只在第二轮：models 抓取时钥匙串恰好变（换号落在飞行中）
  let runs = 0;
  const catalog = { status: 'fresh', models: ['gemini-current'], fetchedAtMs: clock - 10 };
  const posts = [];
  const triggers = [];
  const opts = {
    source: 'antigravity', url: 'https://gw.example', key: 'k', stateFile, intervalMs: 900_000, now: () => clock,
    keychainStamp: () => stamp,
    onTrigger: (reason) => triggers.push(reason),
    fetchQuota: async () => { runs += 1; return parseAntigravityUsage(FIXTURE); },
    fetchModelsCatalog: async () => { if (flipMidFlight) stamp = '20261130230000Z'; return catalog; },
    fetchFn: async (url, init) => { posts.push(JSON.parse(init.body)); return Response.json({ ok: true }); },
  };
  // 首轮：正常采集，随额度推送目录，落钥匙串基线
  const first = await syncObservedQuota(opts);
  assert.equal(first.identityShifted, undefined);
  assert.deepEqual(posts[0].modelsCatalog, { ...catalog, accountEpoch: first.accountEpoch });
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).keychainStamp, '20261130220000Z');
  // 第二轮（force 触发）：额度抓取后、models 抓取时钥匙串换号 → 飞行中混合
  clock += 60_000;
  flipMidFlight = true;
  const shifted = await syncObservedQuota({ ...opts, force: true });
  assert.equal(shifted.identityShifted, true);
  assert.equal(shifted.accountEpoch, first.accountEpoch, '本轮 epoch 维持（下一轮重采再换）');
  assert.equal(posts[1].modelsCatalog, undefined, '可能混合新旧账号的目录不随额度推送');
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).keychainStamp, '20261130220000Z', '不推进到 shift 后的值');
  // 下一轮：mdat 已不同于旧基线 → keyChanged 立即重采，换新 epoch
  clock += 6_000;
  const reprobe = await syncObservedQuota(opts);
  assert.equal(reprobe.identityShifted, undefined);
  assert.notEqual(reprobe.accountEpoch, first.accountEpoch, '重采后换新 epoch');
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).keychainStamp, '20261130230000Z');
  assert.deepEqual(triggers, ['keychain'], '下一轮 keyChanged 触发立即重采');
  assert.equal(runs, 3);
});

test('F-17: quota-side stamp changes require corroborated identity and new logins veto the catalog', async (t) => {
  const cases = [
    { label: 'stamp changed without a quota account', stampChanged: true, missingAccount: true, shifted: true },
    { label: 'different login during quota with unchanged stamp', newLogin: true, shifted: true },
    { label: 'stamp changed on the same account', stampChanged: true, shifted: false },
  ];
  for (const { label, stampChanged, missingAccount, newLogin, shifted } of cases) {
    await t.test(label, async (t) => {
      const stateFile = join(tempDir(t), 'quota.json');
      let clock = 1_000_000;
      let stamp = 'stamp-before';
      let login = null;
      const quota = { ...parseAntigravityUsage(FIXTURE), account: 'old***on@gmail.com' };
      const posts = [];
      const catalog = { status: 'fresh', models: ['gemini-current'], fetchedAtMs: clock };
      const opts = { source: 'antigravity', stateFile, url: 'https://gw.example', key: 'k', now: () => clock,
        keychainStamp: () => stamp, detectLogin: (since) => login?.at >= since ? login : null,
        fetchQuota: async () => quota, fetchModelsCatalog: async () => catalog,
        fetchFn: async (url, init) => { posts.push(JSON.parse(init.body)); return Response.json({ ok: true }); } };
      assert.equal((await syncObservedQuota(opts)).verifiedKeychainStamp, 'stamp-before');
      clock += 60_000;
      const result = await syncObservedQuota({ ...opts, force: true, fetchQuota: async () => {
        if (stampChanged) stamp = 'stamp-after';
        if (newLogin) login = { at: clock, account: 'new***on@gmail.com' };
        return missingAccount ? { ...quota, account: null } : quota;
      } });
      assert.equal(result.identityShifted, shifted ? true : undefined);
      assert.equal(result.verifiedKeychainStamp, shifted ? null : 'stamp-after');
      assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).keychainStamp, shifted ? 'stamp-before' : 'stamp-after');
      assert.deepEqual(posts[1].modelsCatalog, shifted ? undefined : { ...catalog, accountEpoch: result.accountEpoch });
    });
  }
});

test('collect：F-17 飞行中换号（额度抓取与 models 抓取之间钥匙串变化）→ 本轮跳过激活回合', async (t) => {
  const home = tempDir(t);
  const bin = join(home, 'agy'); writeFileSync(bin, '');
  const stateDir = join(home, 'state');
  let stamp = '20261130220000Z';
  let modelsFetched = false;
  const urls = [];
  const modelsText = readFileSync(new URL('./fixtures/agy-models.txt', import.meta.url), 'utf8');
  const opts = {
    argv: ['--once', '--sources=antigravity'], home, platform: 'darwin', log: { log: () => {}, error: () => {} },
    env: { MODEL_GATEWAY_URL: 'https://gw.example', USAGE_SYNC_KEY: 'k', USAGE_SYNC_STATE_DIR: stateDir, ANTIGRAVITY_CLI_BIN: bin },
    fetchFn: async (url) => { urls.push(url.pathname); return { ok: true, json: async () => ({}) }; },
    execFileFn: (b, args, o, cb) => {
      if (args[0] === 'models') { modelsFetched = true; return cb(null, modelsText); }
      return cb(null, JSON.stringify(FIXTURE));
    },
    execFileSyncFn: () => {
      // models 抓取之后钥匙串变（新账号登录恰好落在飞行中）：postModelsStamp ≠ postQuotaStamp
      if (modelsFetched) stamp = '20261130222801Z';
      return `keychain: "/Users/x/Library/Keychains/login.keychain-db"\nattributes:\n    "mdat"<timedate>=0x00  "${stamp}\\000"\n`;
    },
  };
  assert.equal(await runCollect(opts), 0);
  // 额度照常推送（不带混合目录），但本机身份未验证 → 跳过激活 claim 回合
  assert.deepEqual(urls, ['/internal/usage/quota'], '本轮跳过 /internal/activator/gemini/claim');
  assert.equal(JSON.parse(readFileSync(join(stateDir, 'antigravity-quota.json'), 'utf8')).keychainStamp, '20261130220000Z', '基线不推进（下一轮 keyChanged 立即重采新账号）');
});

test('钥匙串基线补落：老状态（无 keychainStamp）在间隔门内跳过时只写基线，不动 lastAttemptAt', async (t) => {
  const dir = tempDir(t);
  let clock = 1_000_000;
  const stateFile = join(dir, 'q.json');
  writeFileSync(stateFile, JSON.stringify({ lastAttemptAt: clock - 60000, lastSuccessAt: clock - 60000, account: 'a***t@gmail.com' }));
  const opts = {
    source: 'antigravity', url: 'https://gw.example', key: 'k', stateFile, intervalMs: 900000, now: () => clock,
    keychainStamp: () => '20261130220000Z',
    fetchQuota: async () => { throw new Error('间隔内不应跑 CLI'); },
    fetchFn: async () => ({ ok: true }),
  };
  assert.equal(await syncObservedQuota(opts), null, '间隔内跳过');
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(state.keychainStamp, '20261130220000Z', '补一次基线');
  assert.equal(state.lastAttemptAt, clock - 60000, '不改 lastAttemptAt');
});

test('触发原因上报：登录行换号 → onTrigger(login)', async (t) => {
  const dir = tempDir(t);
  const logDir = join(dir, 'log'); mkdirSync(logDir);
  let clock = new Date(2026, 10, 30, 23, 20, 0).getTime();
  const triggers = [];
  const login = (name, time, email) => writeFileSync(join(logDir, name), `I1130 ${time}.000001 1 server_oauth.go:221] applyAuthResult: email=${email}, authMethod=consumer\n`);
  const opts = {
    source: 'antigravity', url: 'https://gw.example', key: 'k', stateFile: join(dir, 'q.json'), now: () => clock,
    detectLogin: () => findAntigravityLogin(logDir, 0, clock),
    onTrigger: (reason) => triggers.push(reason),
    fetchQuota: async () => ({ ...parseAntigravityUsage(FIXTURE), account: 'old***on@gmail.com' }),
    fetchFn: async () => ({ ok: true }),
  };
  login('cli-a.log', '23:19:00', 'old.person@gmail.com');
  await syncObservedQuota(opts);
  clock += 5 * 60000;
  login('cli-b.log', '23:24:00', 'newaccount@gmail.com');
  await syncObservedQuota(opts);
  assert.deepEqual(triggers, ['login']);
});

test('syncObservedQuota：间隔内跳过；失败也记尝试时间（不重试轰炸）', async (t) => {
  const dir = tempDir(t);
  let clock = 1_000_000, runs = 0;
  const sent = [];
  const opts = {
    source: 'antigravity', device: 'mac-mini', url: 'https://gw.example', key: 'k', stateFile: join(dir, 'q.json'), intervalMs: 900000, now: () => clock,
    fetchQuota: async () => { runs++; return parseAntigravityUsage(FIXTURE); },
    fetchFn: async (url, req) => { sent.push({ url: url.href, body: JSON.parse(req.body), auth: req.headers.authorization }); return { ok: true }; },
  };
  assert.equal((await syncObservedQuota(opts)).weekly.usedPercent, 6);
  assert.equal(sent[0].url, 'https://gw.example/internal/usage/quota');
  assert.equal(sent[0].auth, 'Bearer k');
  assert.deepEqual([sent[0].body.source, sent[0].body.device, sent[0].body.fetchedAt], ['antigravity', 'mac-mini', new Date(1_000_000).toISOString()]);
  clock += 60000;
  assert.equal(await syncObservedQuota(opts), null, '15 分钟内不再跑 CLI');
  assert.equal(runs, 1);
  clock += 900000;
  await assert.rejects(syncObservedQuota({ ...opts, fetchQuota: async () => { runs++; throw new Error('agy 超时'); } }), /agy 超时/);
  clock += 60000;
  assert.equal(await syncObservedQuota(opts), null, '失败后同样等满间隔');
  assert.equal(runs, 2);
});

test('syncObservedQuota keeps the epoch stable until the account or keychain changes', async (t) => {
  const stateFile = join(tempDir(t), 'quota.json');
  let clock = 1_000_000;
  let account = 'a***@example.com';
  let stamp = 'stamp-a';
  const pushes = [];
  const deps = { source: 'antigravity', url: 'https://gw.example', key: 'k', stateFile, intervalMs: 60_000,
    now: () => clock, keychainStamp: () => stamp,
    fetchQuota: async () => ({ ...parseAntigravityUsage(FIXTURE), account }),
    fetchFn: async (url, init) => { pushes.push(JSON.parse(init.body)); return { ok: true }; } };
  const first = await syncObservedQuota(deps);
  assert.match(first.accountEpoch, /^[a-f0-9]{16}$/);
  assert.equal(first.accountChanged, false);
  clock += 60_000;
  assert.equal((await syncObservedQuota(deps)).accountEpoch, first.accountEpoch);
  clock += 60_000;
  account = 'b***@example.com';
  const switched = await syncObservedQuota(deps);
  assert.notEqual(switched.accountEpoch, first.accountEpoch);
  assert.equal(switched.accountChanged, true);
  clock += 5_000;
  stamp = 'stamp-b';
  const keyChanged = await syncObservedQuota(deps);
  assert.notEqual(keyChanged.accountEpoch, switched.accountEpoch);
  assert.equal(keyChanged.accountChanged, true);
  assert.deepEqual(pushes.map(push => push.accountEpoch), [first.accountEpoch, first.accountEpoch, switched.accountEpoch, keyChanged.accountEpoch]);
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(state.accountEpoch, keyChanged.accountEpoch);
  assert.equal(state.accountEpochAt, clock);
});

test('ObservedQuotaStore 按需采集请求状态机：置位幂等 → 认领一次 → 新快照兑现；认领 2 分钟后才可重新置位，TTL 过期', () => {
  let clock = 1_000_000;
  const store = new ObservedQuotaStore({ now: () => clock });
  const at = store.request('gemini');
  assert.equal(store.pendingRequest('gemini'), at, '置位后在途');
  assert.equal(store.request('gemini'), at, '未兑现时重复点击幂等沿用');
  assert.deepEqual(store.takeRequests(), ['gemini'], '认领下发');
  assert.deepEqual(store.takeRequests(), [], '已认领不重复下发');
  assert.equal(store.pendingRequest('gemini'), at, 'claimed 仍在途（面板保持等待）');
  clock += 60_000;
  assert.equal(store.request('gemini'), at, '认领后 <2 分钟不重置（防连点轰炸）');
  clock += 61_000;
  const at2 = store.request('gemini');
  assert.notEqual(at2, at, '认领后 ≥2 分钟允许重新置位（agy 失败后可重试）');
  assert.deepEqual(store.takeRequests(), ['gemini']);
  const snap = (ms, used) => ({ fiveHour: { usedPercent: used, resetsAt: null }, weekly: null, groups: [], fetchedAt: new Date(ms).toISOString() });
  assert.equal(store.set('gemini', snap(clock, 42), 'mac-mini'), true);
  assert.equal(store.pendingRequest('gemini'), null, '新快照兑现请求');
  assert.equal(store.sourceDevice('gemini'), 'mac-mini', '记录推送设备供心跳定向');
  clock += 5_000;
  const at3 = store.request('gemini');
  clock += 10 * 60_000 + 1;
  assert.equal(store.pendingRequest('gemini'), null, 'TTL 10 分钟未兑现 → 过期');
  assert.deepEqual(store.takeRequests(), []);
  assert.notEqual(at3, at2);
});

test('syncObservedQuota force：绕过常规间隔门，保留 5s 同轮竞态护栏（MG61）', async (t) => {
  const dir = tempDir(t);
  let clock = 1_000_000, runs = 0;
  const opts = {
    source: 'antigravity', device: 'mac-mini', url: 'https://gw.example', key: 'k', stateFile: join(dir, 'q.json'), intervalMs: 900000, now: () => clock,
    fetchQuota: async () => { runs++; return parseAntigravityUsage(FIXTURE); },
    fetchFn: async () => ({ ok: true }),
  };
  await syncObservedQuota(opts);
  assert.equal(runs, 1);
  clock += 60_000;
  assert.equal((await syncObservedQuota({ ...opts, force: true })).weekly.usedPercent, 6, '间隔内 force 也立即跑');
  assert.equal(runs, 2);
  clock += 2_000;
  assert.equal(await syncObservedQuota({ ...opts, force: true }), null, '5s 护栏内跳过');
  assert.equal(runs, 2);
  clock += 4_000;
  assert.equal((await syncObservedQuota({ ...opts, force: true })).weekly.usedPercent, 6);
  assert.equal(runs, 3);
  assert.equal(await syncObservedQuota(opts), null, '常规路径仍受 15 分钟门约束');
  assert.equal(runs, 3);
});

test('ObservedQuotaStore：持久化、乱序旧快照忽略、超时标 stale', (t) => {
  const file = join(tempDir(t), 'observed-quota.json');
  let clock = Date.parse('2026-11-26T06:00:00Z');
  const store = new ObservedQuotaStore({ file, now: () => clock });
  const snap = (at, used) => ({ fiveHour: { usedPercent: used, resetsAt: null }, weekly: null, groups: [], fetchedAt: at });
  assert.equal(store.set('gemini', snap('2026-11-26T06:00:00.000Z', 10), 'mac-mini'), true);
  assert.equal(store.set('gemini', snap('2026-11-26T05:00:00.000Z', 99)), false, '旧快照不覆盖');
  const reloaded = new ObservedQuotaStore({ file, now: () => clock });
  assert.deepEqual(reloaded.snapshot().gemini, { ok: true, level: null, tiers: { fiveHour: { usedPercent: 10, resetsAt: null }, weekly: null }, fetchedAt: '2026-11-26T06:00:00.000Z', stale: false, accountEpoch: null, modelsCatalog: null });
  clock += 46 * 60000;
  assert.equal(reloaded.snapshot().gemini.stale, true);
  writeFileSync(file, '{broken');
  assert.deepEqual(new ObservedQuotaStore({ file }).snapshot(), {}, '损坏文件 → 空快照');
});

test('ObservedQuotaStore normalizes dynamic level and subBuckets under a configured ID, keeping the Gemini wire key', (t) => {
  const file = join(tempDir(t), 'observed-quota.json');
  const now = Date.parse('2026-11-26T06:00:00Z');
  const fetchedAt = new Date(now).toISOString();
  const opts = { file, now: () => now, geminiProviderId: 'google-subscription' };
  const raw = parseAntigravityUsage({ ...FIXTURE, command: {
    ...FIXTURE.command, data: { ...FIXTURE.command.data, level: 'Ultra' },
  } });
  const snap = validateAntigravityQuota({ quota: raw, fetchedAt }, now);
  const store = new ObservedQuotaStore(opts);
  assert.equal(store.request('google-subscription'), fetchedAt);
  assert.equal(store.pendingRequest('gemini'), fetchedAt);
  assert.deepEqual(store.takeRequests(), ['gemini']);
  assert.equal(store.set('gemini', snap, 'mac-mini'), true);
  assert.equal(store.pendingRequest('google-subscription'), null);
  assert.equal(store.sourceDevice('google-subscription'), 'mac-mini');
  assert.deepEqual(store.latest('google-subscription'), store.latest('gemini'));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))), ['gemini']);

  const reloaded = new ObservedQuotaStore(opts);
  const view = reloaded.snapshot();
  assert.deepEqual(Object.keys(view), ['google-subscription']);
  assert.equal(view['google-subscription'].level, 'Ultra');
  assert.deepEqual(view['google-subscription'].tiers.subBuckets, [{
    id: 'claude-and-gpt-models', label: 'Claude and GPT models',
    fiveHour: { usedPercent: 50, resetsAt: null }, weekly: { usedPercent: 0, resetsAt: null },
  }]);
  assert.equal(reloaded.set('google-subscription', { ...snap, level: null }), true);
  assert.equal(reloaded.latest('gemini').level, null);
});

test('接收端 /internal/usage/quota → 看板 gemini 卡片 tiers（不进路由用 quotaStore）', async (t) => {
  process.env.TEST_AGQ_KEY = 'agq-test-only';
  t.after(() => delete process.env.TEST_AGQ_KEY);
  const cfg = validateConfig({
    gateway: { keys: ['k'] },
    providers: [{ id: 'p', driver: 'openai', baseUrl: 'https://x/v1/chat/completions', apiKeyRef: 'env:K', models: ['m'] }],
    jobs: { activate: { enabled: false } },
    observedUsage: { enabled: true, apiKeyRef: 'env:TEST_AGQ_KEY' },
  });
  const observedQuota = new ObservedQuotaStore();
  const routingSnapshots = [];
  const quotaStore = { snapshot: () => { const s = {}; routingSnapshots.push(s); return s; }, probeIds: () => [] };
  const server = http.createServer(createRequestHandler({ config: cfg, catalog: { providers: [...cfg.providers, GEMINI] }, quotaStore, observedQuota }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, key = 'agq-test-only') => fetch(`${base}/internal/usage/quota`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
  const quota = parseAntigravityUsage(FIXTURE);
  const fetchedAt = new Date().toISOString();
  assert.equal((await post({ source: 'antigravity', fetchedAt, quota }, 'wrong')).status, 401);
  assert.equal((await post({ source: 'codex', fetchedAt, quota })).status, 400);
  assert.equal((await post({ source: 'antigravity', fetchedAt, quota: { fiveHour: null, weekly: null } })).status, 400);
  assert.deepEqual(await (await post({ source: 'antigravity', device: 'mac-mini', fetchedAt, quota })).json(), { ok: true, stored: true });
  assert.equal(observedQuota.state.gemini.device, 'mac-mini');
  assert.ok(routingSnapshots.every((s) => !('gemini' in s)), '快照不并入路由 quotaStore');

  const dash = buildDashboardData({ catalog: { providers: [GEMINI] }, events: new EventLog(10), quotaStore, observedQuota });
  const gm = dash.providers[0];
  assert.equal(gm.quotaKind, 'tiers');
  assert.equal(gm.probe.supported, false, '无刷新按钮（不是网关探测）');
  assert.deepEqual(gm.quota.weekly, { usedPercent: 6, resetsAt: '2026-12-02T14:50:01.000Z' });
  assert.deepEqual(gm.quota.groups, [{ name: 'Claude and GPT models', fiveHour: { usedPercent: 50, resetsAt: null }, weekly: { usedPercent: 0, resetsAt: null } }]);
  // MG61：按需采集请求态随看板数据下发（置位后非空；兑现/过期后回 null）
  const requestedAt = observedQuota.request('gemini');
  assert.equal(buildDashboardData({ catalog: { providers: [GEMINI] }, events: new EventLog(10), quotaStore, observedQuota }).providers[0].quotaRequestedAt, requestedAt);
  assert.equal(buildDashboardData({ catalog: { providers: [GEMINI] }, events: new EventLog(10), quotaStore, observedQuota: new ObservedQuotaStore() }).providers[0].quotaRequestedAt, null, '无请求时为 null');

  // 渲染：5h/周进度条 + 第三方组次级明细；不报用量与成本；芯片走额度判定
  const html = readFileSync(new URL('../src/dashboard/console.html', import.meta.url), 'utf8');
  const block = html.split('<script>').slice(1).map(s => s.split('</script>')[0]).find(s => s.includes('quotaCard'));
  const defs = block.slice(0, block.indexOf("document.addEventListener('change'"));
  const sandbox = { matchMedia: () => ({ matches: false }), document: { querySelector: () => null, querySelectorAll: () => [], getElementById: () => ({ innerHTML: '' }), addEventListener() {}, documentElement: { classList: { toggle() {} } } } };
  const { quotaCard } = runInNewContext(defs + "\nS = { features: {}, dayClient: [{ day: TODAY, client: 'antigravity-cli', tokens: 4000, cost: 0.5 }] };\n({ quotaCard })", sandbox);
  const card = quotaCard({ ...gm, name: 'Gemini' });
  assert.match(card, /5 小时额度[\s\S]*本周额度/);
  assert.match(card, /q-plan">Pro</, '套餐只显示档位词');
  assert.doesNotMatch(quotaCard({ ...gm, name: 'Gemini', quota: { ...gm.quota, account: 'new***nt@gmail.com' } }), /q-plan">[^<]*gmail\.com/, '快照账号不渲染到卡片');
  assert.match(card, /data-to="6"/);
  assert.match(card, /Claude and GPT models · 5 小时 50% · 本周 0%/);
  assert.doesNotMatch(card, /今日 Tokens|折算成本|\$0\.5/);
  assert.match(card, /正常/);
  assert.doesNotMatch(card, /订阅直连|data-probe=/);
  // MG61 按需采集按钮：两个分支都渲染；等待态看服务端 quotaRequestedAt，不用原生 disabled
  assert.match(card, /data-quota-req="gemini"/);
  assert.match(card, /aria-disabled="false"/);
  assert.match(card, /请求采集器立即刷新额度/);
  const waiting = quotaCard({ ...gm, name: 'Gemini', quotaRequestedAt: '2026-11-26T06:00:00.000Z' });
  assert.match(waiting, /class="icon-btn is-wait"/);
  assert.match(waiting, /aria-disabled="true"/);
  assert.match(waiting, /已请求采集，等待采集器推送/);
  const placeholder = quotaCard({ ...gm, name: 'Gemini', quota: null, quotaRequestedAt: null });
  assert.match(placeholder, /额度快照待采集器推送/);
  assert.match(placeholder, /data-quota-req="gemini"/, '占位分支同样有按钮');
  assert.match(placeholder, /aria-disabled="false"/);
  const exhausted = quotaCard({ ...gm, name: 'Gemini', quota: { ...gm.quota, fiveHour: { usedPercent: 100, resetsAt: null } } });
  assert.match(exhausted, /待重置/);
  assert.match(exhausted, /窗口未开始计时/);
});

test('心跳 ack 定向下发按需采集请求；/internal/usage/quota/request 同源 + CSRF 防护（MG61）', async (t) => {
  process.env.TEST_AGQ_ADMIN = 'agq-admin';
  process.env.TEST_AGQ_SHARED = 'agq-shared';
  process.env.TEST_AGQ_MINI = 'agq-mini';
  process.env.TEST_AGQ_NAS = 'agq-nas';
  process.env.TEST_AGQ_ENROLL = 'agq-enroll';
  process.env.TEST_AGQ_ACCESS = 'agq-access';
  t.after(() => { for (const k of ['TEST_AGQ_ADMIN', 'TEST_AGQ_SHARED', 'TEST_AGQ_MINI', 'TEST_AGQ_NAS', 'TEST_AGQ_ENROLL', 'TEST_AGQ_ACCESS']) delete process.env[k]; });
  const cfg = validateConfig({
    gateway: { keys: ['k'], adminKeyRef: 'env:TEST_AGQ_ADMIN' },
    providers: [{ id: 'p', driver: 'openai', baseUrl: 'https://x/v1/chat/completions', apiKeyRef: 'env:K', models: ['m'] }],
    jobs: { activate: { enabled: false } },
    dashboard: { accessKeyRef: 'env:TEST_AGQ_ACCESS' },
    observedUsage: { enabled: true, apiKeyRef: 'env:TEST_AGQ_SHARED', enrollKeyRef: 'env:TEST_AGQ_ENROLL', devices: [{ name: 'mac-mini', keyRef: 'env:TEST_AGQ_MINI' }, { name: 'nas', keyRef: 'env:TEST_AGQ_NAS' }] },
  });
  const observedQuota = new ObservedQuotaStore();
  const usageLog = new UsageLog({ file: null });
  t.after(() => usageLog.close());
  const events = new EventLog(10);
  const inbox = new ModelInbox({ events });
  const server = http.createServer(createRequestHandler({ config: cfg, catalog: { providers: [...cfg.providers, GEMINI] }, quotaStore: { snapshot: () => ({}), probeIds: () => [] }, observedQuota, usageLog, events, inboxStore: inbox }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const hb = (key, uuid) => fetch(`${base}/internal/devices/heartbeat`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ uuid, hostname: 'h.local', platform: 'mac', agents: [] }) });
  const quota = parseAntigravityUsage(FIXTURE);
  const snap = { ...quota, groups: [], fetchedAt: new Date().toISOString() };
  // 目标设备先行：gemini 快照历来由 mac-mini 推送（心跳定向依据）
  observedQuota.set('gemini', snap, 'mac-mini');

  // 面板置位请求：无会话 401；cookie 但跨站 / 缺 CSRF 403；齐全则 200 并入队
  const postReq = (headers) => fetch(`${base}/internal/usage/quota/request`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
  assert.equal((await postReq({})).status, 401, '无会话拒');
  const login = await fetch(`${base}/login?next=/`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ key: 'agq-access' }), redirect: 'manual' });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const good = { cookie, origin: base, 'sec-fetch-site': 'same-origin', 'x-inbox-csrf': inbox.csrf };
  assert.equal((await postReq({ ...good, 'x-inbox-csrf': 'wrong' })).status, 403);
  assert.equal((await postReq({ ...good, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await postReq({ ...good, origin: 'http://evil.example' })).status, 403);
  assert.equal((await postReq({ authorization: 'Bearer agq-shared', origin: base, 'x-inbox-csrf': inbox.csrf })).status, 403, '采集器凭据无会话仍拒（auth 层 403）');
  const placed = await (await postReq(good)).json();
  assert.equal(placed.ok, true);
  assert.equal(observedQuota.pendingRequest('gemini'), placed.requestedAt);

  // 心跳下发：只给目标设备（最近推送快照者）；claim 后不重复；非目标设备不吞请求
  const mini = await (await hb('agq-mini', 'UUID-MINI-0001')).json();
  assert.deepEqual(mini.quotaRequests, ['gemini'], '目标设备领取');
  assert.deepEqual((await (await hb('agq-mini', 'UUID-MINI-0001')).json()).quotaRequests, undefined, '已认领不重复下发');
  assert.deepEqual((await (await hb('agq-nas', 'UUID-NAS-00001')).json()).quotaRequests, undefined, '非目标设备不消费');
  const enroll = await (await hb('agq-enroll', 'UUID-ENROLL-001')).json();
  assert.equal(enroll.ok, true);
  assert.equal(enroll.quotaRequests, undefined, '入网 key 不能触发采集');
  // 兑现 → 请求清除；legacy 共享 key（无设备名）仍可领取（定向豁免）
  observedQuota.set('gemini', { ...snap, fetchedAt: new Date(Date.now() + 1000).toISOString() }, 'mac-mini');
  assert.equal(observedQuota.pendingRequest('gemini'), null);
  observedQuota.request('gemini');
  const shared = await (await hb('agq-shared', 'UUID-SHARED-001')).json();
  assert.deepEqual(shared.quotaRequests, ['gemini'], '共享 key（设备名未知）保持旧行为可领取');
});

test('heartbeat claims only the quota requests owned by its device, in either arrival order', async (t) => {
  const observedQuota = new ObservedQuotaStore();
  const usageLog = new UsageLog({ file: null });
  t.after(() => usageLog.close());
  const route = createMonitorRoutes({ config: { observedUsage: { enabled: true } }, catalog: { providers: [] }, usageLog, observedQuota });
  const server = http.createServer((req, res) => {
    req.mgAuthorized = true;
    req.mgDevice = req.headers['x-test-device'];
    const url = new URL(req.url, 'http://localhost');
    route(req, res, url, url.pathname).catch((error) => res.destroy(error));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const heartbeat = async (device) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/internal/devices/heartbeat`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-device': device },
      body: JSON.stringify({ uuid: `test-uuid-${device}`, hostname: `${device}.local`, platform: 'mac', agents: [] }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).quotaRequests;
  };

  const owners = { 'device-a': 'gemini', 'device-b': 'other-quota' };
  const snap = { ...parseAntigravityUsage(FIXTURE), fetchedAt: new Date().toISOString() };
  for (const [first, second] of [['device-a', 'device-b'], ['device-b', 'device-a']]) {
    for (const [device, id] of Object.entries(owners)) {
      observedQuota.set(id, snap, device);
      observedQuota.request(id);
    }
    assert.deepEqual(await heartbeat(first), [owners[first]]);
    assert.ok(observedQuota.pendingRequest(owners[second]));
    assert.deepEqual(await heartbeat(second), [owners[second]]);
    assert.equal(await heartbeat(first), undefined);
  }
});

test('collect：装了 agy 才跑 /usage 推送额度；失败不影响用量同步退出码', async (t) => {
  const home = tempDir(t);
  const bin = join(home, 'agy'); writeFileSync(bin, '');
  const urls = [];
  const opts = {
    argv: ['--once', '--sources=antigravity'], home, platform: process.platform, log: () => {},
    env: { MODEL_GATEWAY_URL: 'https://gw.example', USAGE_SYNC_KEY: 'k', USAGE_SYNC_STATE_DIR: join(home, 'state'), ANTIGRAVITY_CLI_BIN: bin },
    fetchFn: async (url) => { urls.push(url.pathname); return { ok: true, json: async () => ({}) }; },
    execFileSyncFn: () => { throw Object.assign(new Error('SecKeychainSearchCopyNext: The specified item could not be found.'), { status: 44 }); }, // 钥匙串条目不存在 → null，不触发
  };
  assert.equal(await runCollect({ ...opts, execFileFn: (b, a, o, cb) => cb(null, JSON.stringify(FIXTURE)) }), 0);
  // 额度推送 + gemini 激活 claim 轮询（拉模式，每轮一问；not-due 静默）
  assert.deepEqual(urls, ['/internal/usage/quota', '/internal/activator/gemini/claim']);
  rmSync(join(home, 'state'), { recursive: true });
  assert.equal(await runCollect({ ...opts, execFileFn: (b, a, o, cb) => cb(new Error('boom')) }), 0, '额度失败只记日志');
  rmSync(join(home, 'state'), { recursive: true });
  urls.length = 0;
  assert.equal(await runCollect({ ...opts, env: { ...opts.env, ANTIGRAVITY_CLI_BIN: join(home, 'missing') }, execFileFn: () => assert.fail('不应调用') }), 0);
  assert.deepEqual(urls, []);
});

test('collect：ANTIGRAVITY_PROVIDER_ID / ANTIGRAVITY_MODELS_INTERVAL_SEC 接线（providerId 路由 + agy models 缓存节奏）', async (t) => {
  const home = tempDir(t);
  const bin = join(home, 'agy'); writeFileSync(bin, '');
  const stateDir = join(home, 'state');
  const modelsText = readFileSync(new URL('./fixtures/agy-models.txt', import.meta.url), 'utf8');
  const claims = [];
  let modelsRuns = 0;
  const mk = (env) => ({
    argv: ['--once', '--sources=antigravity'], home, platform: process.platform, log: () => {},
    env: { MODEL_GATEWAY_URL: 'https://gw.example', USAGE_SYNC_KEY: 'k', USAGE_SYNC_STATE_DIR: stateDir, ANTIGRAVITY_CLI_BIN: bin, ...env },
    fetchFn: async (url, init) => { claims.push({ path: url.pathname, body: init?.body ?? null }); return { ok: true, json: async () => ({}) }; },
    execFileFn: (b, a, o, cb) => { if (a[0] !== '-p') { modelsRuns++; return cb(null, modelsText); } return cb(null, JSON.stringify(FIXTURE)); },
    execFileSyncFn: () => { throw Object.assign(new Error('SecKeychainSearchCopyNext: The specified item could not be found.'), { status: 44 }); },
  });
  const claimOf = (path) => claims.filter((c) => c.path === path);
  // 首轮：providerId 路由到 gemini-alt；agy models 执行一次、落缓存，models 进 claim 体
  assert.equal(await runCollect(mk({ ANTIGRAVITY_PROVIDER_ID: 'gemini-alt' })), 0);
  assert.equal(claimOf('/internal/activator/gemini-alt/claim').length, 1, '不再打默认 gemini 通道');
  assert.equal(claimOf('/internal/activator/gemini/claim').length, 0);
  assert.equal(modelsRuns, 1);
  const cache = JSON.parse(readFileSync(join(stateDir, 'antigravity-models.json'), 'utf8'));
  assert.ok(Number.isFinite(cache.fetchedAtMs));
  assert.ok(cache.models.length >= 15 && cache.models.includes('gemini-4-neon-low'));
  const { accountEpoch } = JSON.parse(claimOf('/internal/usage/quota')[0].body);
  assert.match(accountEpoch, /^[a-f0-9]{16}$/);
  assert.equal(cache.accountEpoch, accountEpoch);
  const freshClaim = { accountEpoch, modelsStatus: 'fresh', models: cache.models, modelsFetchedAtMs: cache.fetchedAtMs };
  assert.deepEqual(JSON.parse(claimOf('/internal/activator/gemini-alt/claim')[0].body), freshClaim);
  // 第二轮（默认 2h 内）：models 命中缓存，不再执行 agy models
  claims.length = 0;
  assert.equal(await runCollect(mk({ ANTIGRAVITY_PROVIDER_ID: 'gemini-alt' })), 0);
  assert.equal(modelsRuns, 1, '2h 门内 agy models 走缓存');
  assert.deepEqual(JSON.parse(claimOf('/internal/activator/gemini-alt/claim')[0].body), freshClaim);
  // ANTIGRAVITY_MODELS_INTERVAL_SEC=300（最小值）：过期即刷新
  const backdate = (ms) => {
    const file = join(stateDir, 'antigravity-models.json');
    const state = JSON.parse(readFileSync(file, 'utf8'));
    state.fetchedAtMs = Date.now() - ms;
    state.lastAttemptAtMs = state.fetchedAtMs;
    writeFileSync(file, JSON.stringify(state));
  };
  claims.length = 0;
  assert.equal(await runCollect(mk({ ANTIGRAVITY_PROVIDER_ID: 'gemini-alt', ANTIGRAVITY_MODELS_INTERVAL_SEC: '300' })), 0);
  assert.equal(modelsRuns, 1, '300s 门内仍走缓存');
  backdate(301_000);
  assert.equal(await runCollect(mk({ ANTIGRAVITY_PROVIDER_ID: 'gemini-alt', ANTIGRAVITY_MODELS_INTERVAL_SEC: '300' })), 0);
  assert.equal(modelsRuns, 2, '300s 过期后重新发现');
  // 非法值回退 7200s：1h 回拨仍在门内，不重新发现
  backdate(3600_000);
  assert.equal(await runCollect(mk({ ANTIGRAVITY_PROVIDER_ID: 'gemini-alt', ANTIGRAVITY_MODELS_INTERVAL_SEC: 'nope' })), 0);
  assert.equal(modelsRuns, 2, '非法值回退 2h 默认');
  // 新键可从 600 权限采集器环境文件读取（ENV_KEYS 收录）
  const envFile = join(home, 'collect.env');
  writeFileSync(envFile, 'ANTIGRAVITY_PROVIDER_ID=gemini-envfile\n', { mode: 0o600 });
  const envOpts = mk({});
  delete envOpts.env.ANTIGRAVITY_PROVIDER_ID;
  assert.equal(await runCollect({ ...envOpts, argv: ['--once', '--sources=antigravity', '--env-file', envFile] }), 0);
  assert.equal(claimOf('/internal/activator/gemini-envfile/claim').length, 1, 'env 文件里的 ANTIGRAVITY_PROVIDER_ID 生效');
});

test('collect：心跳 ack 领取面板按需采集 → force 绕过间隔立即推送；无指令时守门（MG61）', async (t) => {
  const home = tempDir(t);
  const bin = join(home, 'agy'); writeFileSync(bin, '');
  const stateDir = join(home, 'state');
  const mk = (ack) => ({
    argv: ['--once', '--sources=antigravity'], home, platform: process.platform,
    log: { log: () => {}, error: () => {} },
    env: { MODEL_GATEWAY_URL: 'https://gw.example', USAGE_SYNC_KEY: 'k', USAGE_SYNC_DEVICE: 'mac-mini', USAGE_SYNC_STATE_DIR: stateDir, ANTIGRAVITY_CLI_BIN: bin, COLLECT_HEARTBEAT: '1', DEVICE_UUID: 'UUID-TEST-0001' },
    fetchFn: async (url) => ({ ok: true, json: async () => (url.pathname === '/internal/devices/heartbeat' ? ack : {}) }),
    execFileFn: (b, a, o, cb) => cb(null, JSON.stringify(FIXTURE)),
    execFileSyncFn: () => { throw Object.assign(new Error('SecKeychainSearchCopyNext: The specified item could not be found.'), { status: 44 }); }, // 钥匙串条目不存在 → null，不触发
  });
  const fresh = () => { rmSync(stateDir, { recursive: true, force: true }); mkdirSync(stateDir, { recursive: true }); writeFileSync(join(stateDir, 'antigravity-quota.json'), JSON.stringify({ lastAttemptAt: Date.now() - 40_000 })); }; // 刚同步 40s：常规门内、护栏外
  // 刚同步过（间隔门内）：无指令 → 不跑额度；有指令 → 立即跑并推送
  fresh();
  const urls1 = [];
  const run = (opts, urls) => { const fetchFn = opts.fetchFn; opts.fetchFn = async (url) => { urls.push(url.pathname); return fetchFn(url); }; return runCollect(opts); };
  assert.equal(await run(mk({ ok: true, device: 'mac-mini', enrolled: true }), urls1), 0);
  assert.deepEqual(urls1, ['/internal/devices/heartbeat', '/internal/activator/gemini/claim'], '无指令 → 15 分钟门内不跑额度 CLI（激活 claim 轮询照常）');
  fresh();
  const urls2 = [];
  assert.equal(await run(mk({ ok: true, device: 'mac-mini', enrolled: true, quotaRequests: ['gemini'] }), urls2), 0);
  assert.deepEqual(urls2, ['/internal/devices/heartbeat', '/internal/usage/quota', '/internal/activator/gemini/claim'], '领取指令 → force 绕过间隔立即推送');
});

test('collect：钥匙串 mdat 变化（仅 darwin）→ 绕过间隔立即重采并推送，记变更日志', async (t) => {
  const home = tempDir(t);
  const bin = join(home, 'agy'); writeFileSync(bin, '');
  const stateDir = join(home, 'state');
  let stamp = '20261130220000Z';
  const urls = [], logs = [];
  const claims = [];
  let modelsRuns = 0;
  const modelsText = readFileSync(new URL('./fixtures/agy-models.txt', import.meta.url), 'utf8');
  const opts = {
    argv: ['--once', '--sources=antigravity'], home, platform: 'darwin', log: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
    env: { MODEL_GATEWAY_URL: 'https://gw.example', USAGE_SYNC_KEY: 'k', USAGE_SYNC_STATE_DIR: stateDir, ANTIGRAVITY_CLI_BIN: bin },
    fetchFn: async (url, init) => {
      urls.push(url.pathname);
      if (url.pathname.endsWith('/claim')) claims.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({}) };
    },
    execFileFn: (bin, args, options, cb) => {
      if (args[0] !== 'models') return cb(null, JSON.stringify(FIXTURE));
      modelsRuns++;
      return stamp === '20261130220000Z' ? cb(null, modelsText) : cb(new Error('timed out'));
    },
    execFileSyncFn: (cmd, args) => {
      assert.equal(cmd, '/usr/bin/security');
      assert.deepEqual(args, ['find-generic-password', '-s', 'gemini', '-a', 'antigravity']);
      return `keychain: "/Users/x/Library/Keychains/login.keychain-db"\nattributes:\n    "mdat"<timedate>=0x00  "${stamp}\\000"\n`;
    },
  };
  assert.equal(await runCollect(opts), 0); // 首轮常规采集 + 落钥匙串基线
  assert.deepEqual(urls, ['/internal/usage/quota', '/internal/activator/gemini/claim']);
  assert.equal(JSON.parse(readFileSync(join(stateDir, 'antigravity-quota.json'), 'utf8')).keychainStamp, '20261130220000Z');
  // 刚同步 40s：15 分钟常规门内、5s 同轮护栏外
  const wind = () => {
    const file = join(stateDir, 'antigravity-quota.json');
    const state = JSON.parse(readFileSync(file, 'utf8'));
    state.lastAttemptAt = Date.now() - 40_000;
    writeFileSync(file, JSON.stringify(state));
  };
  wind();
  stamp = '20261130222801Z'; // 换号：钥匙串条目修改时间变化
  urls.length = 0;
  assert.equal(await runCollect(opts), 0);
  assert.deepEqual(urls, ['/internal/usage/quota', '/internal/activator/gemini/claim'], 'mdat 变化绕过间隔立即推送额度');
  assert.equal(modelsRuns, 2, 'same round forces a models refresh');
  assert.equal(claims[0].modelsStatus, 'fresh');
  assert.ok(claims[0].models.length > 0);
  const { accountEpoch } = JSON.parse(readFileSync(join(stateDir, 'antigravity-quota.json'), 'utf8'));
  assert.notEqual(claims[0].accountEpoch, accountEpoch);
  assert.deepEqual(claims[1], { accountEpoch, modelsStatus: 'unavailable' });
  assert.ok(logs.some((m) => m.includes('[usage-sync] antigravity 钥匙串凭据已变更，立即重采额度')), '记变更日志');
});

test('collect：SSH 会话登录了别的账号 → report 告警并推一次 Bark；额度同步跳过时照常检查；同一事件只推一次', async (t) => {
  const home = tempDir(t);
  const bin = join(home, 'agy'); writeFileSync(bin, '');
  const stateDir = join(home, 'state');
  const logDir = join(home, '.gemini', 'antigravity-cli', 'log'); mkdirSync(logDir, { recursive: true });
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = (at) => { const d = new Date(at); return `I${pad(d.getMonth() + 1)}${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
  const loginLine = (at, email) => `${stamp(at)}.131471     1 server_oauth.go:221] applyAuthResult: email=${email}, authMethod=consumer, quotaProject=\n`;
  const sshMarkLine = (at) => `${stamp(at)}.910486       1 composite_token_storage.go:176] Using file-based token storage because SSH session detected\n`;
  const logs = [], bark = [], quotaUrls = [];
  let cliRuns = 0, modelsRuns = 0;
  const opts = {
    argv: ['--once', '--sources=antigravity'], home, platform: process.platform,
    log: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
    env: { MODEL_GATEWAY_URL: 'https://gw.example', USAGE_SYNC_KEY: 'k', USAGE_SYNC_STATE_DIR: stateDir, ANTIGRAVITY_CLI_BIN: bin, COLLECT_BARK_URL: 'https://bark.example/devkey' },
    fetchFn: async (url, req) => {
      if (String(url) === 'https://bark.example/devkey') { bark.push({ body: JSON.parse(req.body) }); return { ok: true }; }
      quotaUrls.push(url.pathname);
      return { ok: true, json: async () => ({}) };
    },
    // 激活器还会跑 `agy models`（发现列表）：空输出触发失败退避；
    // 只统计 /usage 配额 CLI 轮次，models 轮次单独计数。
    execFileFn: (b, a, o, cb) => {
      if (a[0] !== '-p') { modelsRuns++; return cb(null, ''); }
      cliRuns++;
      writeFileSync(a[a.indexOf('--log-file') + 1], loginLine(Date.now(), 'old.person@gmail.com'));
      cb(null, JSON.stringify(FIXTURE));
    },
    execFileSyncFn: () => { throw Object.assign(new Error('SecKeychainSearchCopyNext'), { status: 44 }); }, // 钥匙串条目不存在 → null，不触发
  };
  assert.equal(await runCollect(opts), 0); // 第一轮：额度快照落本机账号基线
  assert.deepEqual(quotaUrls, ['/internal/usage/quota', '/internal/activator/gemini/claim']);
  const quotaState = JSON.parse(readFileSync(join(stateDir, 'antigravity-quota.json'), 'utf8'));
  assert.equal(quotaState.account, 'old***on@gmail.com');
  const snapshotAt = quotaState.lastSuccessAt;
  // 第一轮之后：SSH 窗口登录了别的账号（文件存储标记 + 登录行晚于本机快照）
  writeFileSync(join(logDir, 'cli-ssh.log'), sshMarkLine(snapshotAt + 2000) + loginLine(snapshotAt + 2000, 'newaccount@gmail.com'));
  quotaUrls.length = 0;
  assert.equal(await runCollect(opts), 0, '第二轮告警不影响退出码'); // 额度同步被 15 分钟间隔门跳过，告警照常检查
  assert.equal(cliRuns, 1, '间隔门内不跑 CLI（/usage）');
  assert.equal(modelsRuns, 1, 'agy models 即使无缓存可回落也会退避');
  assert.deepEqual(quotaUrls, ['/internal/activator/gemini/claim'], '额度同步跳过（仅剩激活 claim 轮询）');
  assert.equal(bark.length, 1, 'Bark 推送一次');
  assert.deepEqual([bark[0].body.title, bark[0].body.group], ['Antigravity 账号未同步', 'model-gateway']);
  assert.equal(bark[0].body.body, 'SSH 会话登录了 new***nt@gmail.com，本机会话仍是 old***on@gmail.com；请在本机终端运行 agy 执行 /logout 后重新登录');
  assert.ok(!JSON.stringify(bark[0]).includes('newaccount'), '只推脱敏账号');
  const message = '[usage-sync] antigravity SSH 会话登录了 new***nt@gmail.com，本机会话仍是 old***on@gmail.com；请在本机终端运行 agy 执行 /logout 后重新登录';
  assert.ok(logs.includes(message), 'report 了告警');
  assert.equal(await runCollect(opts), 0); // 第三轮：同一事件去重
  assert.equal(bark.length, 1, '同一事件只推一次');
  assert.equal(logs.filter((m) => m === message).length, 1, '告警日志只记一次');
});

test('UsageLog.observedModels：只取该来源 observed、近 30 天、按 tokens 降序', async () => {
  const { UsageLog } = await import('../src/monitor/store.js');
  const now = Date.now();
  const log = new UsageLog({ now: () => now });
  const row = (id, model, tokens, ago = 0, client = 'antigravity-cli') => ({
    eventId: id.padEnd(64, '0'), ts: new Date(now - ago).toISOString(), model, upstreamModel: model, client,
    providerId: client === 'antigravity-cli' ? 'gemini' : 'claude', path: client === 'antigravity-cli' ? 'antigravity' : 'claude-code',
    kind: 'observed', device: 'mac', usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0 }, reported: true,
  });
  log.importSubscription([
    row('a', 'gemini-4-hydrogen', 100), row('b', 'gemini-4-neon', 900), row('c', 'gemini-4-hydrogen', 50),
    row('d', 'gemini-4-argon', 5000, 40 * 864e5), // 超出 30 天窗口
    row('e', 'claude-opus-5-5', 99999, 0, 'claude-code'), // 其他来源
  ]);
  assert.deepEqual(log.observedModels({ client: 'antigravity-cli', now }), ['gemini-4-neon', 'gemini-4-hydrogen']);
  assert.deepEqual(log.observedModels({ client: 'nobody', now }), []);
});

test('accountSince：同账号常规刷新不推进（SSH 换号告警水位），账号变化才更新', async (t) => {
  const dir = tempDir(t);
  let clock = 1_000_000, account = 'old***on@gmail.com';
  const opts = {
    source: 'antigravity', url: 'https://gw.example', key: 'k', stateFile: join(dir, 'q.json'), intervalMs: 900000, now: () => clock,
    fetchQuota: async () => ({ ...parseAntigravityUsage(FIXTURE), account }), fetchFn: async () => ({ ok: true }),
  };
  const since = () => JSON.parse(readFileSync(opts.stateFile, 'utf8')).accountSince;
  await syncObservedQuota(opts);
  assert.equal(since(), 1_000_000);
  clock += 900000;
  await syncObservedQuota(opts);
  assert.equal(since(), 1_000_000, '同账号常规刷新不推进');
  account = 'new***nt@gmail.com'; clock += 900000;
  await syncObservedQuota(opts);
  assert.equal(since(), clock, '账号变化才更新');
});
