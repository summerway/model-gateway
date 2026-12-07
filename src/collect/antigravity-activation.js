// antigravity-activation.js — Gemini 5h 窗口激活执行器（Mac 采集器侧）。
//
// 网关 WindowActivator 持全部状态机（何时该激活、退避、周额度抑制、窗口锚点），
// 本模块每轮采集循环向网关领取一个到期回合（拉模式 claim），用官方 agy CLI 发一条
// 最小真实请求，再回报结果。窗口只能由真实用量开启（GLM 同款教训：零用量请求
// 开不了窗；网关不持有 Antigravity 凭据，也不碰其 language server）——所以执行必须
// 落在跑真 CLI 的本机。网关重启/采集器失联由 claim TTL 到期自动收扫为失败，不阻塞
// 采集循环；claim 拉模式天然防网关侧对死执行器轰炸。
//
// 温和性：每轮至多一个回合、单次最小请求；not-due 是常态（轻量一问一答）。

// providerId 参数化：网关側是通用 /internal/activator/:providerId/{claim,result} 通道
// （MG78），本执行器默认 gemini，可用 providerId / ANTIGRAVITY_PROVIDER_ID 换目标。

// agy models 发现（MG79）：2h 缓存（默认 7200s，最小 300s），解析复用
// src/providers/shared/agy-models.js 的 parseAgyModelsOutput；models 列表随 claim
// 体上报（≤ 24 KiB），超限整体不发（绝不截断）并限频告警。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseAgyModelsOutput } from '../providers/shared/agy-models.js';

export const DEFAULT_MODELS_INTERVAL_SEC = 7200;
export const MIN_MODELS_INTERVAL_SEC = 300;
export const MODELS_PAYLOAD_MAX_BYTES = 24 * 1024;
export const MODELS_FAILURE_BACKOFF_MS = 15 * 60 * 1000;

const MODELS_EXEC_TIMEOUT_MS = 30_000;
const MODELS_MAX_BUFFER = 1024 * 1024;

/**
 * 跑一次 `agy models` 并解析出模型 id 列表（非模型形态/JSON/不可解析 → 空数组）。
 * CLI 错误/超时直接拒绝（由 readCachedAntigravityModels 接住回落缓存）。
 * @param {{ bin: string, execFileFn: Function, timeoutMs?: number }} deps
 * @returns {Promise<string[]>}
 */
export async function fetchAntigravityModels({ bin, execFileFn, timeoutMs = MODELS_EXEC_TIMEOUT_MS }) {
  return parseAgyModelsOutput(String(await readModelsOutput({ bin, execFileFn, timeoutMs }) ?? ''));
}

function readModelsOutput({ bin, execFileFn, timeoutMs = MODELS_EXEC_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    execFileFn(bin, ['models'], { timeout: timeoutMs, maxBuffer: MODELS_MAX_BUFFER, windowsHide: true },
      (error, out) => (error ? reject(error) : resolve(out)));
  });
}

function writeModelsState(stateFile, state) {
  mkdirSync(dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, stateFile);
}

/**
 * 读取（必要时刷新）缓存的 agy models 列表：interval 内用缓存，过期重跑一次
 * `agy models` 并原子落盘（0600 tmp+rename）。CLI 错误/超时或异常输出只回落同账号缓存。
 */
export async function readCachedAntigravityModelsWithStatus({ bin, execFileFn, stateFile = null,
  intervalMs = DEFAULT_MODELS_INTERVAL_SEC * 1000, now = Date.now, accountEpoch = null, invalidate = false }) {
  if (!execFileFn) return { models: [], status: 'unavailable' };
  let cached = null;
  let lastAttemptAtMs = null;
  if (!invalidate && stateFile && existsSync(stateFile)) {
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
      if ((parsed?.accountEpoch ?? null) === accountEpoch) {
        if (Array.isArray(parsed?.models) && Number.isFinite(parsed.fetchedAtMs)) cached = parsed;
        if (Number.isFinite(parsed?.lastAttemptAtMs)) lastAttemptAtMs = parsed.lastAttemptAtMs;
      }
    } catch { /* 损坏/不可读缓存视为无缓存 */ }
  }
  const t = now();
  if (cached && cached.status !== 'stale' && t >= cached.fetchedAtMs && t - cached.fetchedAtMs < intervalMs) {
    return { models: cached.models, status: cached.models.length ? 'fresh' : 'empty', fetchedAtMs: cached.fetchedAtMs };
  }
  const fallback = { models: cached?.models ?? [], status: cached ? 'stale' : 'unavailable',
    ...(cached ? { fetchedAtMs: cached.fetchedAtMs } : {}) };
  if (lastAttemptAtMs !== null && t >= lastAttemptAtMs && t - lastAttemptAtMs < Math.min(MODELS_FAILURE_BACKOFF_MS, intervalMs)) {
    return fallback;
  }
  let result = fallback;
  let fetchedAtMs = cached?.fetchedAtMs ?? null;
  try {
    const stdout = await readModelsOutput({ bin, execFileFn });
    const models = parseAgyModelsOutput(stdout);
    if (models.length || (typeof stdout === 'string' && /^(?:\[\s*\])?$/.test(stdout.trim()))) {
      result = { models, status: models.length ? 'fresh' : 'empty' };
      fetchedAtMs = now();
    }
  } catch {}
  if (stateFile) {
    try {
      writeModelsState(stateFile, { fetchedAtMs, lastAttemptAtMs: now(), ...result, ...(accountEpoch ? { accountEpoch } : {}) });
    } catch {}
  }
  return fetchedAtMs === null ? result : { ...result, fetchedAtMs };
}

export async function readCachedAntigravityModels(opts) {
  const { models, status } = await readCachedAntigravityModelsWithStatus(opts);
  return status === 'unavailable' ? null : models;
}

// 超限告警限频：同一 state（stateFile）至多每 intervalMs 一条，进程内记忆
const oversizeWarnAt = new Map();

function warnOversizedModels(stateKey, intervalMs, now, log) {
  if (!log) return;
  const t = now();
  const last = oversizeWarnAt.get(stateKey) ?? -Infinity;
  if (t - last < intervalMs) return;
  oversizeWarnAt.set(stateKey, t);
  const message = `[usage-sync] agy models 列表超过 ${MODELS_PAYLOAD_MAX_BYTES} 字节上限，claim 不携带 models（不截断）`;
  if (typeof log === 'function') log('error', message);
  else if (typeof log.warn === 'function') log.warn(message);
  else if (typeof log.error === 'function') log.error(message);
}

const CLAIM_TIMEOUT_MS = 10 * 1000; // 网关内网直连，10s 足够

/**
 * 跑一轮：领取 → 执行 → 回报。返回 { ran:false, reason?, dueAt? }（常态）或
 * { ran:true, ok, error?, durationMs? }。任一环节网络失败抛错（调用方只记日志，
 * claim 会在网关侧 TTL 过期，不影响退出码）。
 * @param {{ bin: string, url: string, key: string, providerId?: string,
 *           fetchFn?: Function, execFileFn?: Function, modelsStateFile?: string|null,
 *           modelsIntervalMs?: number, now?: () => number, log?: *,
 *           accountEpoch?: string|null, invalidateModels?: boolean }} deps
 */
export async function runGeminiActivationRound({ bin, url, key, providerId = 'gemini', fetchFn = globalThis.fetch, execFileFn,
  modelsStateFile = null, modelsIntervalMs = DEFAULT_MODELS_INTERVAL_SEC * 1000, now = Date.now, log = null,
  accountEpoch = null, invalidateModels = false, verifyIdentity = null }) {
  if (!bin || !url || !key) return { ran: false, reason: 'gemini activation not configured' };
  const pid = encodeURIComponent(providerId || 'gemini');
  const { models, status, fetchedAtMs } = modelsStateFile
    ? await readCachedAntigravityModelsWithStatus({ bin, execFileFn, stateFile: modelsStateFile, intervalMs: modelsIntervalMs,
      now, accountEpoch, invalidate: invalidateModels })
    : { models: [], status: 'unavailable' };
  const claimBody = { ...(accountEpoch ? { accountEpoch } : {}), modelsStatus: status,
    ...(fetchedAtMs !== undefined ? { modelsFetchedAtMs: fetchedAtMs } : {}) };
  const claimInit = {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
  };
  if (models.length > 0) {
    const candidate = JSON.stringify({ ...claimBody, models });
    if (Buffer.byteLength(candidate, 'utf8') <= MODELS_PAYLOAD_MAX_BYTES) {
      claimInit.body = candidate;
    } else {
      claimInit.body = JSON.stringify({ ...claimBody, modelsOverflow: true });
      warnOversizedModels(String(modelsStateFile), modelsIntervalMs, now, log);
    }
  }
  claimInit.body ??= JSON.stringify(claimBody);
  const claimResp = await fetchFn(new URL(`/internal/activator/${pid}/claim`, url), claimInit);
  if (!claimResp.ok) throw new Error(`claim HTTP ${claimResp.status}`);
  const claim = await claimResp.json();
  if (!claim?.due) return { ran: false, reason: claim?.reason ?? 'not due', ...(claim?.dueAt ? { dueAt: claim.dueAt } : {}) };
  if (verifyIdentity && !verifyIdentity()) {
    await reportResult({ ok: false, error: 'local account switched before execution' }).catch(() => {});
    return { ran: false, reason: 'identity_shifted' };
  }

  // 执行：agy print 模式单条最小请求（必须产生真实用量才能锚定窗口）。
  // --log-file /dev/null 不落会话日志（激活不是会话）；--print-timeout 兜底 CLI
  // 内部卡死；execFile timeout 再加 15s 冷启动余量。空输出按失败处理（print 模式
  // 正常必有文本，异常形态宁可退避重试也不误报成功）。
  const args = [
    '-p', claim.prompt,
    '--model', claim.model,
    '--output-format', 'text',
    '--disable-slash-commands',
    '--print-timeout', `${claim.timeoutSec}s`,
    '--log-file', '/dev/null',
  ];
  const startedAt = Date.now();
  const outcome = { ok: false, status: null, error: null, durationMs: 0 };
  try {
    const stdout = await new Promise((resolve, reject) => {
      execFileFn(bin, args, { timeout: (claim.timeoutSec + 15) * 1000, maxBuffer: 1024 * 1024, windowsHide: true },
        // node execFile 的错误对象不携带 stderr（它是回调第三参），手动挂上——
        // 否则失败只能看到「Command failed: <argv>」，拿不到 CLI 的真实报错
        (error, out, errStderr) => (error ? reject(Object.assign(error, { stderr: errStderr ?? error.stderr ?? '' })) : resolve(out)));
    });
    if (String(stdout).trim() === '') throw new Error('agy printed empty output');
    outcome.ok = true;
    outcome.status = 0;
  } catch (error) {
    outcome.ok = false;
    outcome.status = typeof error?.code === 'number' ? error.code : null; // execFile 退出码；ENOENT 等字符串形态记 null
    outcome.error = String(error?.stderr || error?.message || error).slice(0, 300);
  }
  outcome.durationMs = Date.now() - startedAt;
  if (outcome.ok && verifyIdentity && !verifyIdentity()) {
    outcome.ok = false;
    outcome.error = 'local account switched during execution';
  }

  await reportResult({
    ok: outcome.ok,
    ...(outcome.status !== null ? { status: outcome.status } : {}),
    ...(outcome.error ? { error: outcome.error } : {}),
    durationMs: outcome.durationMs,
  });
  return { ran: true, ok: outcome.ok, ...(outcome.error ? { error: outcome.error } : {}), durationMs: outcome.durationMs };

  async function reportResult(result) {
    const reportResp = await fetchFn(new URL(`/internal/activator/${pid}/result`, url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ claimId: claim.claimId, ...result }),
      signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
    });
    if (!reportResp.ok) throw new Error(`result report HTTP ${reportResp.status}`);
  }
}
