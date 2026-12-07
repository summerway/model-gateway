// availability.js — 任务开工前额度预检（MG65，GET /v1/availability 的纯函数核心）。
//
// 聚合四路只读信号（provider registry 凭据健康位、熔断相位、QuotaProbe served 快照、
// observed 订阅快照），把「这个模型/渠道现在能不能接任务」压成一个整体结论 + 每渠道明细。
// 纯只读：不触发探测（不调 refresh）、不改链序；快照缺位时宁可报 unknown 也不臆断。

import { buildChain, quotaExhaustion } from '../gateway/chain.js';

/** tier 重置时间归一：QuotaProbe 是 resetMs（毫秒），observed 快照只有 resetsAt（ISO）。
 *  quotaExhaustion 的「resetMs 已过 → 已重置」判定要求毫秒数，两口径统一到 resetMs。 */
function normalizeTier(t) {
  if (t == null || typeof t !== 'object') return null;
  const raw = typeof t.resetMs === 'number' ? t.resetMs
    : (typeof t.resetsAt === 'string' ? Date.parse(t.resetsAt) : null);
  // 非法日期（NaN）与上游的 0 占位都视为「无重置时间」
  return { ...t, resetMs: Number.isFinite(raw) && raw > 0 ? raw : null };
}

/** 单渠道判定（顺序：凭据 → 熔断 → 额度快照）。 */
function judgeProvider(p, { quotaSnap, observedSnap, probeIds, registrySnap, circuitSnap, now }) {
  const id = p.id;
  const driver = p.driver ?? p.type ?? null;
  // 无快照渠道的明细（凭据/熔断/no_probe）：fetchedAt、stale 均为 null。
  const bare = (status, reason, resetAt) => ({
    id, type: driver, driver, status, reason, resetAt: resetAt ?? null, fetchedAt: null, stale: null,
  });
  // 1. codex 凭据不可用（registry 健康位 healthy:false）：请求必败，无恢复时间。
  // 凭据健康位：codex 在 registry；dashscope 向量位等在 provider 对象自身（与 dashboard-data 同口径）
  if (p.healthy === false || registrySnap[id]?.healthy === false) return bare('unavailable', 'credentials', null);
  // 2. 熔断 open：冷却到点自动转 half-open 试探，resetAt = cooldownEndsAt。
  const cb = circuitSnap[id];
  if (cb?.phase === 'open') return bare('unavailable', 'circuit_open', cb.cooldownEndsAt ?? null);
  // 3. 额度快照：served（QuotaProbe）优先，observed 只补位（同一 id 不会两边都有）。
  const q = quotaSnap[id] ?? observedSnap[id];
  const withQ = (status, reason, resetAt) => ({
    id, type: driver, driver, status, reason, resetAt: resetAt ?? null,
    fetchedAt: q?.fetchedAt ?? null, stale: q?.stale ?? null,
    ...(q?.account != null ? { account: q.account } : {}),
  });
  if (q?.ok) {
    // 余额型（deepseek 等按量渠道）：probe 明说不可用，或余额 ≤ 0。
    if (q.isAvailable === false || (q.balance != null && Number(q.balance.total) <= 0)) {
      return withQ('exhausted', 'balance', null);
    }
    // 额度型：fiveHour / weekly 两个 tier 分别判定（disabled 档跳过，MG62）。
    // quotaExhaustion 内部：周额度/30 天档 stale 仍生效，5h 档仅新鲜时判定。
    const hits = [];
    for (const k of ['fiveHour', 'weekly']) {
      const t = q.tiers?.[k];
      if (t?.disabled === true) continue;
      const hit = quotaExhaustion(
        { ok: true, stale: q.stale, tiers: { [k]: normalizeTier(t) } },
        { threshold: 100, weeklyThreshold: 100, now },
      );
      if (hit) hits.push({ tier: k, resetMs: hit.resetMs });
    }
    if (hits.length > 0) {
      // resetAt 取命中档中最晚的重置（单渠道要等所有命中的窗口都恢复）；
      // 任一命中档缺重置时间 → null（无法预告恢复点）。
      const resetAt = hits.every((h) => typeof h.resetMs === 'number')
        ? new Date(Math.max(...hits.map((h) => h.resetMs))).toISOString()
        : null;
      return withQ('exhausted', 'quota_' + hits.map((h) => h.tier).join('+'), resetAt);
    }
    if (q.stale === true) return withQ('unknown', 'stale', null);
    return withQ('available', 'ok', null);
  }
  if (q) return withQ('unknown', 'probe_failed', null);
  // 4. 无快照：在探针名单里 → 数据未到；不在 → 按量渠道无探针，凭据与熔断无恙即视为可用。
  // 订阅监控位（gemini/claude，monitor:true）没有快照 = 数据未到，不能当按量渠道放行
  if (p.monitor === true || probeIds.includes(id)) return bare('unknown', 'no_snapshot', null);
  return bare('available', 'no_probe', null);
}

/**
 * 聚合渠道信号 → 开工前额度预检结论（MG65）。
 * @param {object} o
 *   catalog: displayCatalog()；target: { model } 或 { provider }；
 *   quotaSnap/observedSnap: quotaStore / ObservedQuotaStore 的 snapshot()；
 *   probeIds: quotaStore.probeIds()；registrySnap/circuitSnap: registry / 熔断器 snapshot()；
 *   now: 时钟注入（测试用）。
 * @returns {{ status, target, checkedAt, earliestResetAt, providers } | null}
 *   模型/渠道不存在 → null（HTTP 层转 404）。时间字段一律 ISO 字符串或 null。
 */
export function buildAvailability({ catalog, target, quotaSnap = {}, observedSnap = {}, probeIds = [], registrySnap = {}, circuitSnap = {}, now = Date.now() }) {
  let chain;
  if (target?.model) {
    // 模型查询以可路由渠道为准（网关请求只走它们）；只有模型仅属于订阅监控位时才回退监控位
    const routable = buildChain({ providers: catalog.providers.filter((p) => p.monitor !== true) }, target.model);
    chain = routable.length ? routable : buildChain(catalog, target.model);
  }
  else if (target?.provider) chain = catalog.providers.filter((p) => p.id === target.provider);
  else return null;
  if (!chain || chain.length === 0) return null;

  const providers = chain.map((p) =>
    judgeProvider(p, { quotaSnap, observedSnap, probeIds, registrySnap, circuitSnap, now }));
  // 整体：任一渠道可用即可用；否则有 exhausted 报 exhausted；都不确定 → unknown。
  const status = providers.some((c) => c.status === 'available')
    ? 'available'
    : providers.some((c) => c.status === 'exhausted') ? 'exhausted' : 'unknown';
  // earliestResetAt：非 available 渠道 resetAt 的最小值（跨渠道任一恢复即可用）；
  // 整体 available、或候选全缺恢复时间 → null。
  let earliestResetAt = null;
  if (status !== 'available') {
    const ms = providers
      .filter((c) => c.status !== 'available' && c.resetAt != null)
      .map((c) => Date.parse(c.resetAt))
      .filter(Number.isFinite);
    if (ms.length > 0) earliestResetAt = new Date(Math.min(...ms)).toISOString();
  }
  return { status, target, checkedAt: new Date(now).toISOString(), earliestResetAt, providers };
}
