// observed-push.js — Mac 采集器的推送一轮：收集 → POST /internal/usage/observed → 确认后保存游标。
// 游标只在网关完整确认后写盘；失败抛错由调用方退避重试（接收端按 eventId 幂等，重发安全）。

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * @param {object} o
 * @param {'codex'|'claude-code'} o.source
 * @param {(state: object) => { events: object[], state: object }} o.collect
 * @returns {Promise<number>} 本轮推送条数
 */
export async function syncObserved({ source, collect, stateFile, url, key, device = 'mac', fetchFn = fetch }) {
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
  const batch = collect(state);
  if (batch.events.length) {
    if (!key) throw new Error('缺少用量同步密钥');
    const response = await fetchFn(new URL('/internal/usage/observed', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ source, device, events: batch.events }),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`用量同步 HTTP ${response.status}`);
    const ack = await response.json();
    if (ack.accepted !== batch.events.length) throw new Error('接收确认不完整，保留游标以便重试');
  }
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile + '.tmp', JSON.stringify(batch.state), { mode: 0o600 });
  renameSync(stateFile + '.tmp', stateFile);
  return batch.events.length;
}

/**
 * 订阅额度快照推送（低频）：距上次尝试不足 intervalMs 直接跳过（返回 null），否则
 * fetchQuota() → POST /internal/usage/quota → 写状态。无论成败都记 lastAttemptAt —— 失败
 * 不重试轰炸，等下一个间隔（官方 CLI 每次冷启动约 8s，绝不并发、不追补）。
 * force:true —— 网关心跳下发的「面板按需刷新」：跳过常规间隔门，仅保留 5s 同轮竞态护栏
 * （与上一轮尝试隔 5s 内仍跳过，防同秒双跑）；连点频率由网关侧 request/claim 状态机
 * （认领 2 分钟内不重置）限住，这里不再叠加大门槛 —— 否则「刚自动同步完就点按钮」
 * 的请求会被拒后悬到 TTL 超时。
 * detectLogin(sinceMs)：上次尝试之后出现了与上次快照不同账号的登录 → 视同 force 立即重采。
 * 成功后 lastSuccessAt 前移，同一登录事件只触发一次；失败则下一轮补采。
 * keychainStamp()：读 macOS 钥匙串凭据条目的修改时间（mdat，只读属性）；与上次记录不同 → 视同
 * 换号立即重采（登录日志可能没有新行）。首轮只落基线不触发；成功后取跑完 /usage 之后的值作新
 * 基线（agy 可能自刷新 token 改写钥匙串，避免下一轮误判），失败路径不更新 → 下一轮仍判定为变化。
 * onTrigger(reason)：本轮因 'login' / 'keychain' 绕过间隔时回调一次（force 不回调，调用方另行记日志）。
 * F-17：钥匙串在额度抓取与 models 目录抓取之间发生变化（飞行中换号）→ 本轮不带
 * modelsCatalog 推送、不推进钥匙串基线（下一轮 keyChanged 立即重采），返回值带
 * identityShifted: true —— 调用方据此视本机身份未验证，跳过依赖 epoch 的本地动作。
 * @returns {Promise<object|null>} 本轮推送的快照；跳过时 null
 */
export async function syncObservedQuota({ source, fetchQuota, fetchModelsCatalog, stateFile, url, key, device = 'mac', fetchFn = fetch, intervalMs = 900000, force = false, detectLogin, keychainStamp, onTrigger, now = Date.now }) {
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
  const t = now();
  const stamp = keychainStamp?.();
  // 换号检测只在常规间隔门内做（到期本来就要采）；水位用上次成功时刻 —— 换号后的重采失败了，下一轮仍会补采
  const since = state.lastSuccessAt ?? state.lastAttemptAt;
  const due = !Number.isFinite(state.lastAttemptAt) || t - state.lastAttemptAt >= intervalMs || t < state.lastAttemptAt;
  const login = !force && !due && state.account && detectLogin ? detectLogin(since) : null;
  const switched = Boolean(login && login.at > since && login.account !== state.account);
  // 钥匙串 mdat 变化 = 换号/重新登录；首轮（state 无 keychainStamp）只落基线不触发
  const keyChanged = typeof stamp === 'string' && typeof state.keychainStamp === 'string' && stamp !== state.keychainStamp;
  // 触发型重采（换号/钥匙串）上一次失败了 → 退避 60s，免得积压追赶循环里每批都重启 agy
  const failedLast = Number.isFinite(state.lastFailedAt) && state.lastFailedAt > (state.lastSuccessAt ?? 0);
  const gate = force ? 5000 : switched || keyChanged ? (failedLast ? 60000 : 5000) : intervalMs;
  const save = (patch) => {
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile + '.tmp', JSON.stringify({ ...state, ...patch }), { mode: 0o600 });
    renameSync(stateFile + '.tmp', stateFile);
  };
  if (Number.isFinite(state.lastAttemptAt) && t - state.lastAttemptAt < gate && t >= state.lastAttemptAt) {
    // 被间隔门跳过：只补一次钥匙串基线（不动 lastAttemptAt），否则下一轮会把首次读到的 mdat 当成变化
    if (typeof stamp === 'string' && typeof state.keychainStamp !== 'string') save({ keychainStamp: stamp });
    return null;
  }
  if (!force && (switched || keyChanged)) onTrigger?.(switched ? 'login' : 'keychain');
  save({ lastAttemptAt: t });
  let quota;
  try {
    quota = await pushQuota();
  } catch (error) {
    const done = now();
    save({ lastAttemptAt: done, lastFailedAt: done }); // 以失败完成时刻计门，CLI 超时 30s 也不会立刻重入
    throw error;
  }
  return quota;

  async function pushQuota() {
  const quota = await fetchQuota();
  // F-17：取完额度立刻读一次 mdat —— 后续与 models 目录抓取后的值比对，捕捉飞行中换号
  const postQuotaStamp = keychainStamp?.();
  const account = quota.account ?? (switched ? login.account : state.account) ?? null;
  const newEpoch = account !== (state.account ?? null) || keyChanged || !state.accountEpoch;
  const accountEpoch = newEpoch
    ? createHash('sha256').update(`${quota.account ?? ''}|${stamp ?? ''}|${t}`).digest('hex').slice(0, 16)
    : state.accountEpoch;
  if (!key) throw new Error('缺少用量同步密钥');
  const accountChanged = Boolean(switched || keyChanged || (quota.account && state.account && quota.account !== state.account));
  const catalog = await fetchModelsCatalog?.({ accountEpoch, accountChanged });
  const postModelsStamp = keychainStamp?.();
  // F-17：钥匙串在额度抓取与 models 抓取之间又变了（换号/重登录落在飞行中）→ 本次
  // 快照可能混入新旧两个账号的数据：不带 modelsCatalog 推送、不推进钥匙串基线
  // （下一轮 keyChanged 立即重采新账号），并告知调用方本机身份本轮未验证。
  const stampChangedDuringQuota = typeof stamp === 'string' && typeof postQuotaStamp === 'string' && postQuotaStamp !== stamp;
  const stampChangedDuringModels = typeof postQuotaStamp === 'string' && typeof postModelsStamp === 'string' && postModelsStamp !== postQuotaStamp;
  const loginDuringRound = detectLogin ? detectLogin(t) : null;
  const switchedDuringRound = Boolean(loginDuringRound && loginDuringRound.at >= t && quota.account && loginDuringRound.account !== quota.account);
  const midFlightShift = stampChangedDuringModels || switchedDuringRound || (stampChangedDuringQuota && (
    !quota.account || !state.account || (quota.account !== state.account && !switched && !keyChanged)
  ));
  const modelsCatalog = !midFlightShift && catalog && Array.isArray(catalog.models) && catalog.models.length <= 200
    && catalog.models.every(model => typeof model === 'string' && model.trim().length > 0 && model.length <= 128)
    && ['fresh', 'empty', 'unavailable', 'stale'].includes(catalog.status)
    && (catalog.fetchedAtMs === undefined || (Number.isFinite(catalog.fetchedAtMs) && catalog.fetchedAtMs >= 0 && catalog.fetchedAtMs <= now() + 300_000))
    ? { status: catalog.status, models: catalog.models, fetchedAtMs: catalog.fetchedAtMs, accountEpoch } : null;
  const response = await fetchFn(new URL('/internal/usage/quota', url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ source, device, fetchedAt: new Date(t).toISOString(), quota, accountEpoch,
      ...(modelsCatalog ? { modelsCatalog } : {}) }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`额度同步 HTTP ${response.status}`);
  // 提交基线：正常路径取跑完 models 之后的值（agy 可能自刷新 token 改写钥匙串，取跑完
  // 之后的值避免下一轮误判）；飞行中换号则保留 shift 前的值，下一轮 keyChanged 重采。
  // null 保留旧值。
  const finalStamp = midFlightShift
    ? (state.keychainStamp ?? stamp)
    : (postModelsStamp ?? postQuotaStamp ?? stamp);
  // accountSince：本机账号首次记录/变更的时刻。SSH 换号告警以它为水位 —— 常规刷新推进 lastSuccessAt 不能吞掉告警
  const accountSince = account && account === state.account && Number.isFinite(state.accountSince) ? state.accountSince : t;
  save({ lastAttemptAt: t, lastSuccessAt: t, account, accountSince, accountEpoch,
    ...(newEpoch ? { accountEpochAt: t } : {}),
    ...(typeof finalStamp === 'string' ? { keychainStamp: finalStamp } : {}) });
  return midFlightShift
    ? { ...quota, accountEpoch, accountChanged, identityShifted: true, verifiedKeychainStamp: null }
    : { ...quota, accountEpoch, accountChanged, verifiedKeychainStamp: finalStamp ?? null };
  }
}
