// chain.js — 模型 → provider 链构建与额度/熔断感知排序（纯函数）。
// 请求路径（router）与展示聚合（ops/dashboard-data）共用同一口径。

import { getManifest } from '../providers/index.js';

function hasTierRoutingQuota(provider) {
  const quota = getManifest(provider?.driver ?? provider?.type)?.capabilities?.quota;
  return quota?.affectsRouting === true && quota?.kind === 'tiers';
}

/** Build the per-model ordered provider chain from the catalog.
 *  noFallback=true（客户端带 X-Gateway-No-Fallback: 1|true）：仅保留原生直接服务
 *  该 requested 模型的 provider，排除任何经 fallbackModelMap 改写为其他模型/跨家族
 *  的降级候选。 */
export function buildChain(catalog, model, { noFallback = false } = {}) {
  return catalog.providers.filter((p) => {
    if (noFallback) return p.models.includes(model) && upstreamModel(p, model) === model;
    return p.models.includes(model) ||
      (Object.hasOwn(p.fallbackModelMap ?? {}, model) && p.models.includes(p.fallbackModelMap[model]));
  });
}

export function upstreamModel(provider, requested) {
  return Object.hasOwn(provider.fallbackModelMap ?? {}, requested)
    ? provider.fallbackModelMap[requested] : requested;
}

/** Quota snapshot → exhaustion info, or null when the channel is fine.
 *  Shape: { tier: 'fiveHour'|'weekly', usedPercent, threshold, resetMs|null }.
 *  判定顺序：周额度 → 30 天订阅上限档（fiveHour.windowSeconds>=86400）→ 5 小时档。
 *  周额度/30 天档用满会持续很久（可能数天），偶发探测失败（stale 快照）不应
 *  把渠道推回链头，因此 stale 时仍生效；resetMs 已过视为已重置、不再判耗尽，
 *  缺 resetMs 时按百分比生效。5 小时档只在快照新鲜时判定（原行为）。
 *  供 orderChainByQuota / recordQuotaTransitions / 后续 /v1/availability（MG65）复用。 */
export function quotaExhaustion(q, { threshold = 95, weeklyThreshold = 100, now = Date.now() } = {}) {
  if (!q?.ok) return null;
  // 周额度/30 天订阅上限共用判据：阈值 weeklyThreshold，resetMs 已过 → 不算。
  const capHit = (t) => {
    if (typeof t?.usedPercent !== 'number' || t.usedPercent < weeklyThreshold) return null;
    if (typeof t.resetMs === 'number' && t.resetMs <= now) return null;
    return { usedPercent: t.usedPercent, threshold: weeklyThreshold, resetMs: t.resetMs ?? null };
  };
  const weekly = capHit(q.tiers?.weekly);
  if (weekly) return { tier: 'weekly', ...weekly };
  const f = q.tiers?.fiveHour;
  if (typeof f?.windowSeconds === 'number' && f.windowSeconds >= 86400) {
    // 30 天档即订阅上限档：判定到此为止，不再落入 5 小时阈值（否则 95–99% 或已重置的 30 天档会被误降级）
    const cap = capHit(f);
    return cap ? { tier: 'fiveHour', ...cap } : null;
  }
  if (q.stale === true) return null;
  if (typeof f?.resetMs === 'number' && f.resetMs > 0 && f.resetMs <= now) return null; // 窗口已重置、快照未刷新
  if (typeof f?.usedPercent === 'number' && f.usedPercent >= threshold) {
    return { tier: 'fiveHour', usedPercent: f.usedPercent, threshold, resetMs: f.resetMs ?? null };
  }
  return null;
}

/** Quota-aware chain ordering: GLM/Codex providers whose quota is
 *  (nearly) exhausted — 5h window, or weekly/30-day subscription cap — get
 *  demoted to the tail of the chain — backup channels serve first, the
 *  exhausted provider stays as a last resort (small requests may still
 *  pass). 熔断冷却中的 provider（breaker.isDemoted）在同一 seam
 *  一并降级——仍然不移除，单 provider 链照发。Pure function; emits nothing
 *  (transition events are the caller's job). */
export function orderChainByQuota(chain, quotaSnap, { threshold = 95, weeklyThreshold = 100, breaker, now = Date.now() } = {}) {
  const exhausted = (p) => {
    if (!hasTierRoutingQuota(p)) return false;
    return quotaExhaustion(quotaSnap?.[p.id], { threshold, weeklyThreshold, now }) !== null;
  };
  const demoted = (p) => exhausted(p) || (breaker?.isDemoted?.(p.id) ?? false);
  return [
    ...chain.filter((p) => !demoted(p)),
    ...chain.filter(demoted),
  ];
}

/** Track quota-exhaustion transitions and record events on change.
 *  Persistent state (Map) owned by the caller — one event per episode.
 *  快照 stale/失败时保持 state 不变（不复位）——否则探测恢复后会重复记 demoted；
 *  恢复（restored）只在拿到新鲜且未耗尽的快照时才记。 */
export function recordQuotaTransitions({ providers, quotaSnap, state, events, threshold = 95, weeklyThreshold = 100, now = Date.now() }) {
  for (const p of providers) {
    if (!hasTierRoutingQuota(p)) continue;
    const q = quotaSnap?.[p.id];
    const hit = quotaExhaustion(q, { threshold, weeklyThreshold, now });
    const isExhausted = hit !== null;
    const prev = state.get(p.id) ?? false;
    if (isExhausted) {
      if (!prev) {
        events?.record('quota_demoted', {
          providerId: p.id, usedPercent: hit.usedPercent, threshold: hit.threshold, tier: hit.tier,
        });
      }
      state.set(p.id, true);
    } else if (prev && q?.ok && q.stale !== true) {
      const ev = { providerId: p.id };
      const pct = typeof q.tiers?.fiveHour?.usedPercent === 'number'
        ? q.tiers.fiveHour.usedPercent : q.tiers?.weekly?.usedPercent;
      if (typeof pct === 'number') ev.usedPercent = pct;
      events?.record('quota_restored', ev);
      state.set(p.id, false);
    }
  }
}
