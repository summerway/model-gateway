// Codex (OpenAI subscription) quota driver (active-probe source).
//
// Thin adapter over the legacy `src/ops/codex-quota.js` helper, exposing the
// unified driver contract `{ isConfigured, resolveQuotaBase, probe }`.
// OAuth credentials come from the provider runtime registry (token manager
// with auto-refresh + single-flight); missing/unhealthy runtime is reported
// as a probe-time error, matching the legacy QuotaProbe behavior.
// Loaded lazily via registry.loadQuotaDriver — never imported statically.

import { codexQuotaBase, probeCodexUsage } from '../../ops/codex-quota.js';

/**
 * Always true: codex is OAuth-based, so there is no config-time credential
 * to check — a missing registry/token fails at probe time instead.
 */
export function isConfigured() {
  return true;
}

/** WHAM usage endpoint origin (constant; baseUrl origin is applied inside the probe). */
export function resolveQuotaBase() {
  return codexQuotaBase();
}

/** Extract the token manager from a registry entry (entry or its runtime).
 *  调用方（probe）负责捕获 registry.get 抛错并归入 { ok:false, error } 通道。 */
function tokenManagerOf(registry, providerId) {
  const entry = registry?.get?.(providerId);
  if (!entry) return null;
  const runtime = entry.runtime ?? entry;
  if (runtime?.tokenManager) return runtime.tokenManager;
  return typeof runtime?.getAccessToken === 'function' ? runtime : null;
}

/** registry.get 抛错时的探测错误文案（区别于普通的 registry miss）。 */
function registryError(providerId, err) {
  return `codex registry lookup failed for ${providerId} (${err?.message ?? err})`;
}

/**
 * Probe one codex provider's usage via the WHAM backend.
 * Never throws — returns `{ ok: true, level, plan, tiers, ... }` where
 * `level` mirrors `plan` (kept for compat), or `{ ok: false, error }`.
 *
 * @param {{provider: object, registry?: object, fetch?: Function,
 *          timeoutMs?: number, now?: () => number}} opts
 */
export async function probe({ provider, registry, fetch, timeoutMs, now }) {
  // 依赖（registry.get）抛错也要走「不抛出」契约：返回 { ok:false, error } 而不是 reject
  let tokenManager;
  try {
    tokenManager = tokenManagerOf(registry, provider?.id);
  } catch (err) {
    return { ok: false, level: null, plan: null, tiers: {}, error: registryError(provider?.id, err) };
  }
  if (!tokenManager) {
    return { ok: false, level: null, plan: null, tiers: {}, error: 'codex credentials not loaded (registry miss)' };
  }
  const res = await probeCodexUsage({
    getAccessToken: () => tokenManager.getAccessToken(),
    accountId: tokenManager.credentials?.accountId ?? null,
    baseUrl: provider?.baseUrl,
    ...(fetch ? { fetch } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    now,
  });
  const plan = res.ok && typeof res.plan === 'string' ? res.plan : null;
  return {
    ...res,
    plan,
    level: plan ?? null,
    ...(res.ok ? {} : { tiers: res.tiers ?? {} }),
  };
}
