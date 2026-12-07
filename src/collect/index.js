// Cross-platform observed usage collector.
import { homedir, hostname } from 'node:os';
import { posix, win32 } from 'node:path';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { resolvePaths } from '../paths.js';
import { SOURCES, quotaPushSources } from '../monitor/sources/index.js';
import { driverNames, getManifest } from '../providers/index.js';
import { syncObserved, syncObservedQuota } from '../monitor/observed-push.js';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { detectAgents, fingerprint, runHook, sendHeartbeat } from './device.js';
import { keychainModified } from './keychain.js';
import { checkSshLoginMismatch } from './ssh-alert.js';
import { readCachedAntigravityModelsWithStatus, runGeminiActivationRound } from './antigravity-activation.js';

// device-agent（MG28）：DEVICE_ENROLL_KEY（未注册时只发心跳）、COLLECT_PRE_HOOK（每轮前置命令，
// 如 git pull + converge.py apply --self）、SKILLS_DISTRIBUTION（agent 检测规则来源）、
// COLLECT_HEARTBEAT=0 关闭心跳、DEVICE_UUID / DEVICE_PLATFORM 覆盖指纹。
const ENV_KEYS = ['MODEL_GATEWAY_URL', 'USAGE_SYNC_KEY', 'CODEX_USAGE_SYNC_KEY', 'CODEX_SESSION_DIR', 'CODEX_USAGE_STATE_FILE', 'CLAUDE_PROJECTS_DIR', 'ANTIGRAVITY_CONVERSATIONS_DIR', 'ANTIGRAVITY_CLI_BIN', 'ANTIGRAVITY_QUOTA_INTERVAL_SEC', 'ANTIGRAVITY_KEYCHAIN_SERVICE', 'ANTIGRAVITY_KEYCHAIN_ACCOUNT', 'ANTIGRAVITY_ACTIVATION', 'ANTIGRAVITY_PROVIDER_ID', 'ANTIGRAVITY_MODELS_INTERVAL_SEC', 'USAGE_SYNC_STATE_DIR', 'USAGE_SYNC_DEVICE',
  'DEVICE_ENROLL_KEY', 'COLLECT_PRE_HOOK', 'SKILLS_DISTRIBUTION', 'COLLECT_HEARTBEAT', 'DEVICE_UUID', 'DEVICE_PLATFORM', 'COLLECT_BARK_URL'];

export function normalizeDevice(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'device';
}

function option(argv, name) {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} 需要一个参数`);
  return value;
}

export async function runCollect({
  argv = [], env = process.env, platform = process.platform, home = homedir(),
  fetchFn = fetch, log = console, defaultDevice = normalizeDevice(hostname()), requireEnvFile = true,
  device: deviceDeps = {}, execFileFn = execFile, execFileSyncFn = execFileSync,
} = {}) {
  const report = (level, message) => typeof log === 'function' ? log(message) : log[level](message);
  if (argv.includes('--help')) {
    report('log', `用法：model-gateway collect [--env-file <file>] [--once] [--device NAME] [--sources=${[...SOURCES.keys()].join(',')}]（device-agent：DEVICE_ENROLL_KEY / COLLECT_PRE_HOOK / SKILLS_DISTRIBUTION，见 docs/collect.md）`);
    return 0;
  }
  const join = platform === 'win32' ? win32.join : posix.join;
  env = { ...env };
  const explicitFile = option(argv, '--env-file');
  const envFile = explicitFile ?? (requireEnvFile ? join(resolvePaths({ platform, env, home }).configDir, 'collect.env') : null);
  if (envFile && (explicitFile || existsSync(envFile))) {
    if (platform !== 'win32' && (statSync(envFile).mode & 0o777) !== 0o600) {
      throw new Error('请提供权限为 600 的采集器环境文件');
    }
    for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const match = /^([A-Z_]+)=(.*)$/.exec(line);
      if (!match || !ENV_KEYS.includes(match[1])) continue;
      const value = match[2].trim();
      env[match[1]] = /^(['"]).*\1$/.test(value) ? value.slice(1, -1) : value;
    }
  }
  let gateway;
  try { gateway = new URL(env.MODEL_GATEWAY_URL); } catch { throw new Error('请设置 MODEL_GATEWAY_URL'); }
  if (!['http:', 'https:'].includes(gateway.protocol) || gateway.username || gateway.password) throw new Error('网关地址必须为不含凭据的 http(s) URL');
  const key = env.USAGE_SYNC_KEY ?? env.CODEX_USAGE_SYNC_KEY;
  const enrollKey = env.DEVICE_ENROLL_KEY;
  // 未注册设备只持入网 key：只发心跳，不推用量（不落默认设备名）
  if (!key && !enrollKey) throw new Error('请设置 USAGE_SYNC_KEY（或未注册设备的 DEVICE_ENROLL_KEY）');
  // 心跳 opt-in：显式 COLLECT_HEARTBEAT=1，或配置了任一 device-agent 键；旧采集器行为不变
  const heartbeat = env.COLLECT_HEARTBEAT === '1' || (env.COLLECT_HEARTBEAT !== '0' && Boolean(enrollKey || env.SKILLS_DISTRIBUTION || env.COLLECT_PRE_HOOK));
  const device = option(argv, '--device') ?? env.USAGE_SYNC_DEVICE ?? defaultDevice;
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(device)) throw new Error('device 必须为最多 32 位的小写字母、数字或连字符');
  const sourcesArg = argv.find((a) => a.startsWith('--sources='));
  const sources = sourcesArg ? sourcesArg.slice('--sources='.length).split(',').filter(Boolean) : [...SOURCES.keys()];
  if (!sources.every((s) => SOURCES.has(s))) throw new Error(`--sources 只支持 ${[...SOURCES.keys()].join(',')}`);
  const { stateDir } = resolvePaths({ platform, env, home });
  // Preserve deployed environment overrides and cursor names; new sources use defaults.
  const legacy = {
    codex: { projectsDir: env.CODEX_SESSION_DIR, stateFile: env.CODEX_USAGE_STATE_FILE },
    'claude-code': { projectsDir: env.CLAUDE_PROJECTS_DIR, cursorName: 'claude-usage.json' },
    antigravity: { conversationsDir: env.ANTIGRAVITY_CONVERSATIONS_DIR },
  };
  const plans = Object.fromEntries([...SOURCES.values()].map((source) => {
    const overrides = legacy[source.id] ?? {};
    const paths = source.defaultPaths({ platform, home });
    if (overrides.projectsDir !== undefined) paths.projectsDir = overrides.projectsDir;
    if (overrides.conversationsDir !== undefined) paths.conversationsDir = overrides.conversationsDir;
    return [source.id, {
      stateFile: overrides.stateFile ?? join(stateDir, overrides.cursorName ?? `${source.id}-usage.json`),
      collect: (state) => source.collect({ paths, state, now: Date.now() }),
    }];
  }));
  // 额度推送源计划：驱动 observed.js 的 quotaHooks 声明采集侧接线（CLI 路径 / 登录
  // 日志目录 / 钥匙串凭据 / 抓取函数）。env 覆盖名与状态文件名全部沿用 antigravity-*
  // 历史部署（唯一 push 源是 antigravity，其 source id 恰使 `${source}-quota.json`
  // = antigravity-quota.json，`-ssh-alert.json` 同理）。
  const quotaInterval = Number(env.ANTIGRAVITY_QUOTA_INTERVAL_SEC ?? 300);
  const quotaPlans = quotaPushSources().map((qs) => ({
    source: qs.id,
    hooks: qs.quotaHooks,
    wireId: qs.quotaHooks.wireProviderId,
    bin: env.ANTIGRAVITY_CLI_BIN || qs.quotaHooks.defaultBin({ platform, home }),
    logDir: qs.quotaHooks.logDir({ platform, home }),
    readKeychainStamp: () => keychainModified({
      service: env.ANTIGRAVITY_KEYCHAIN_SERVICE || qs.quotaHooks.defaultKeychain.service,
      account: env.ANTIGRAVITY_KEYCHAIN_ACCOUNT || qs.quotaHooks.defaultKeychain.account,
      platform, execFileSyncFn,
    }),
    stateFile: join(stateDir, `${qs.id}-quota.json`),
    intervalMs: (Number.isFinite(quotaInterval) && quotaInterval >= 180 ? quotaInterval : 300) * 1000,
  }));
  const activationPlan = quotaPlans.find((plan) => sources.includes(plan.source) && driverNames().some((driver) => {
    const { observed, activation } = getManifest(driver).capabilities;
    return observed?.sourceId === plan.source && activation?.mode === 'delegated' && activation?.claimAuth === 'collector';
  }));
  // 激活执行器目标 provider（通用 /internal/activator/:providerId 通道）与 agy models
  // 发现节奏：2h 默认、最小 300s（低于下限/非法值回退 7200s），列表缓存在 stateDir。
  const activationProviderId = (env.ANTIGRAVITY_PROVIDER_ID || 'gemini').trim() || 'gemini';
  const modelsIntervalRaw = Number(env.ANTIGRAVITY_MODELS_INTERVAL_SEC ?? 7200);
  const modelsIntervalMs = (Number.isFinite(modelsIntervalRaw) && modelsIntervalRaw >= 300 ? modelsIntervalRaw : 7200) * 1000;
  const modelsStateFile = join(stateDir, 'antigravity-models.json');
  const once = argv.includes('--once');
  let delay = 1000;
  let finger = null;
  for (;;) {
    let failed = false, full = false, quotaRequestIds = [];
    const quotaSyncFailed = new Set();
    let accountEpoch = null;
    let verifiedStamp = null;
    let identityShifted = false; // F-17：本轮额度抓取中途钥匙串换号 → 本机身份未验证
    const converge = await runHook(env.COLLECT_PRE_HOOK, deviceDeps).catch((error) => ({ ok: false, error: error.message }));
    if (converge) report(converge.ok ? 'log' : 'error', `[device-agent] 前置钩子${converge.ok ? '完成' : '失败'}${converge.changed !== undefined ? `，变更 ${converge.changed}` : ''}${converge.error ? `：${converge.error}` : ''}`);
    if (heartbeat) {
      try {
        finger ??= await fingerprint({ platform, env, ...deviceDeps });
        if (!finger.uuid) throw new Error('无法读取硬件 UUID（可设 DEVICE_UUID）');
        const agents = detectAgents({ file: env.SKILLS_DISTRIBUTION, home, ...deviceDeps });
        const ack = await sendHeartbeat({ url: env.MODEL_GATEWAY_URL, key: key ?? enrollKey, payload: { ...finger, agents, ...(converge ? { converge } : {}) }, fetchFn });
        // MG61 面板按需采集：网关把待处理请求随心跳 ack 下发（旧网关无此字段自然降级）；
        // 只影响本轮额度采集（绕过 15 分钟间隔门），每轮循环开头重置
        // MG61 面板按需采集指令（wire id）：与各额度推送源的 quotaHooks.wireProviderId
        // 匹配（今天只有 gemini/antigravity），额度源各取所需；每轮循环开头重置
        quotaRequestIds = Array.isArray(ack?.quotaRequests) ? ack.quotaRequests : [];
        const quotaForce = quotaPlans.some((qp) => quotaRequestIds.includes(qp.wireId));
        report('log', `[device-agent] 心跳已上报（${ack.enrolled ? `设备 ${ack.device}` : '待注册'}）${quotaForce ? '，已领取面板额度采集请求' : ''}`);
      } catch (error) {
        // 心跳失败不触发用量退避（旧网关无此端点时只记日志）；仅入网模式下计为失败
        if (!key) failed = true;
        report('error', `[device-agent] ${error.message}`);
      }
    }
    for (const source of key ? sources : []) {
      try {
        const count = await syncObserved({ source, device, url: env.MODEL_GATEWAY_URL, key, fetchFn, ...plans[source] });
        report('log', `[usage-sync] ${source} 已同步 ${count} 条计数`);
        if (count === 500) full = true;
      } catch (error) {
        failed = true;
        report('error', `[usage-sync] ${source} ${error.message}`);
      }
    }
    // 订阅额度快照（推送源驱动：quotaHooks 声明 CLI/日志/钥匙串接线；今天唯一源是
    // antigravity 的官方 CLI /usage，默认 15 分钟一次）：未安装 CLI 静默跳过；失败只记
    // 日志，不计入用量同步失败、不触发退避（额度是纯展示数据）；面板按需请求（wire id
    // 匹配）时绕过间隔门立即跑一轮（仅保留 5s 同轮竞态护栏）
    for (const qp of quotaPlans) {
      if (!(key && sources.includes(qp.source) && existsSync(qp.bin))) continue;
      const force = quotaRequestIds.includes(qp.wireId);
      try {
        let previousQuota = {};
        try { previousQuota = JSON.parse(readFileSync(qp.stateFile, 'utf8')); } catch { /* 首轮无状态 */ }
        const previousAccount = previousQuota.account ?? null;
        const quota = await syncObservedQuota({ source: qp.source, device, url: env.MODEL_GATEWAY_URL, key, fetchFn, stateFile: qp.stateFile, intervalMs: qp.intervalMs, force,
          fetchModelsCatalog: qp === activationPlan && modelsStateFile ? async ({ accountEpoch, accountChanged }) =>
            readCachedAntigravityModelsWithStatus({ bin: qp.bin, execFileFn, stateFile: modelsStateFile,
              intervalMs: modelsIntervalMs, accountEpoch, invalidate: accountChanged }) : undefined,
          detectLogin: (since) => qp.hooks.findLogin(qp.logDir, since),
          // 钥匙串 mdat 变化（换号/重新登录，登录日志可能没有新行）也视同换号立即重采；只读属性，不取密码
          keychainStamp: qp.readKeychainStamp,
          onTrigger: (reason) => { if (reason === 'keychain') report('log', `[usage-sync] ${qp.source} 钥匙串凭据已变更，立即重采额度`); },
          fetchQuota: () => {
            mkdirSync(stateDir, { recursive: true });
            return qp.hooks.fetchQuota({ bin: qp.bin, execFileFn, accountLogFile: join(stateDir, `${qp.source}-quota-agy-${process.pid}-${randomUUID()}.log`) });
          } });
        if (!quota && previousQuota.lastFailedAt > (previousQuota.lastSuccessAt ?? 0)) quotaSyncFailed.add(qp);
        if (qp === activationPlan) {
          accountEpoch = quota?.accountEpoch ?? previousQuota.accountEpoch ?? null;
          verifiedStamp = quota ? quota.verifiedKeychainStamp :
            (!quotaSyncFailed.has(qp) ? previousQuota.keychainStamp : null);
          if (quota?.identityShifted === true) identityShifted = true;
        }
        if (quota?.account && previousAccount && quota.account !== previousAccount) report('log', `[usage-sync] ${qp.source} 账号已变更 ${previousAccount} → ${quota.account}`);
        if (quota) report('log', `[usage-sync] ${qp.source} 额度已同步${force ? '（按面板请求即时）' : ''}（5h ${quota.fiveHour?.usedPercent ?? '—'}% · 周 ${quota.weekly?.usedPercent ?? '—'}%）`);
      } catch (error) {
        quotaSyncFailed.add(qp);
        report('error', `[usage-sync] ${qp.source} 额度 ${error.message}`);
      }
      // SSH（文件存储）会话换号告警（MG66）：SSH 窗口里登录别的账号不影响本机钥匙串凭据，
      // 与本机最近快照账号不一致时写日志并（配置了 COLLECT_BARK_URL）推一次 Bark。
      // 独立 try：无论上面额度同步是否跳过/失败都检查；不影响退出码与用量同步。
      try {
        let quotaState = {};
        try { quotaState = JSON.parse(readFileSync(qp.stateFile, 'utf8')); } catch { /* 尚无快照 → 无从比较 */ }
        const sshLogin = qp.hooks.findLogin(qp.logDir, quotaState.accountSince ?? quotaState.lastSuccessAt ?? 0, Date.now(), { storage: 'file' });
        const message = await checkSshLoginMismatch({ sshLogin, localAccount: quotaState.account ?? null, localSnapshotAt: quotaState.accountSince ?? quotaState.lastSuccessAt,
          stateFile: join(stateDir, `${qp.source}-ssh-alert.json`), barkUrl: env.COLLECT_BARK_URL, fetchFn });
        if (message) report('error', `[usage-sync] ${qp.source} ${message}`);
      } catch (error) {
        report('error', `[usage-sync] ${qp.source} 账号告警 ${error.message}`);
      }
    }
    // Gemini 5h 窗口激活（拉模式 claim）：网关状态机决策，本机 agy 执行（窗口仅由
    // 真实用量开启，凭据在本机钥匙串）。每轮循环领一次，not-due 是常态；失败只
    // 记日志不影响退出码（claim 在网关侧 TTL 过期自扫）。ANTIGRAVITY_ACTIVATION=0 关闭。
    // F-17：本轮钥匙串在额度抓取中途变过（换号恰在飞行中）→ 本机身份未验证，跳过
    // 激活回合 —— 绝不用旧 epoch 在刚切换的新账号上跑激活，等下一轮重采后再领。
    if (key && activationPlan && !identityShifted && !quotaSyncFailed.has(activationPlan) && env.ANTIGRAVITY_ACTIVATION !== '0' && existsSync(activationPlan.bin)) {
      try {
        const round = await runGeminiActivationRound({ bin: activationPlan.bin, url: env.MODEL_GATEWAY_URL, key, fetchFn, execFileFn,
          providerId: activationProviderId, modelsStateFile, modelsIntervalMs, log: report, accountEpoch,
          verifyIdentity: verifiedStamp ? () => activationPlan.readKeychainStamp() === verifiedStamp : null });
        if (round.ran) report('log', `[usage-sync] gemini 窗口激活${round.ok ? '成功' : `失败：${round.error ?? '未知错误'}`}（${Math.round((round.durationMs ?? 0) / 100) / 10}s）`);
      } catch (error) {
        report('error', `[usage-sync] gemini 窗口激活 ${error.message}`);
      }
    }
    if (once) {
      if (failed) return 1;
      if (!full) return 0;
      continue;
    }
    delay = failed ? Math.min(Math.max(delay * 2, 30000), 1800000) : full ? 1000 : 300000;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}
