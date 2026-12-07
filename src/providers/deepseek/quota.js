// DeepSeek quota driver (active-probe source).
//
// Thin adapter over the legacy `src/ops/deepseek-quota.js` helpers, exposing
// the unified driver contract `{ isConfigured, resolveQuotaBase, probe }`.
// Loaded lazily via registry.loadQuotaDriver — never imported statically.

import { deepseekBalanceBase, probeDeepseekBalance } from '../../ops/deepseek-quota.js';
import { resolveRef as defaultResolveRef } from '../../config.js';

/** True when the provider can be probed (needs a baseUrl). */
export function isConfigured(provider) {
  return Boolean(provider?.baseUrl);
}

/** Balance endpoint origin derived from the provider baseUrl. */
export function resolveQuotaBase(provider) {
  return deepseekBalanceBase(provider?.baseUrl);
}

/**
 * Probe one DeepSeek provider's balance.
 * Never throws — returns `{ ok: true, isAvailable, balance, ... }` or
 * `{ ok: false, error }` (same normalization as the legacy probe).
 *
 * @param {{provider: object, resolveRef?: Function, fetch?: Function,
 *          timeoutMs?: number}} opts
 */
export async function probe({ provider, resolveRef, fetch, timeoutMs }) {
  const resolve = resolveRef ?? defaultResolveRef;
  // 依赖（resolveRef）抛错也要走「不抛出」契约：返回 { ok:false, error } 而不是 reject
  let apiKey;
  try {
    apiKey = resolve(provider?.apiKeyRef);
  } catch (err) {
    return { ok: false, error: `apiKeyRef resolution failed: ${err?.message ?? err}` };
  }
  if (!apiKey) return { ok: false, error: 'missing API key (apiKeyRef unresolved)' };
  const res = await probeDeepseekBalance({
    baseUrl: provider?.baseUrl,
    apiKey,
    ...(fetch ? { fetch } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  if (!res.ok) return { ok: false, error: res.error ?? 'unknown error', ...(res.status !== undefined ? { status: res.status } : {}) };
  return {
    ok: true,
    isAvailable: res.isAvailable === true,
    balance: res.balance,
    ...(res.status !== undefined ? { status: res.status } : {}),
  };
}
