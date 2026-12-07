// GLM quota driver (active-probe source).
//
// Thin adapter over the legacy `src/ops/glm-quota.js` helpers: keeps the
// existing parse/probe logic (and its unit tests) intact while exposing the
// unified driver contract `{ isConfigured, resolveQuotaBase, probe }`.
// Loaded lazily via registry.loadQuotaDriver — never imported statically.

import { glmQuotaBase, probeGlmQuota } from '../../ops/glm-quota.js';
import { resolveRef as defaultResolveRef } from '../../config.js';

/** True when the provider can be probed (needs a baseUrl). */
export function isConfigured(provider) {
  return Boolean(provider?.baseUrl);
}

/** Monitor endpoint origin derived from the provider baseUrl. */
export function resolveQuotaBase(provider) {
  return glmQuotaBase(provider?.baseUrl);
}

/**
 * Probe the GLM official quota endpoint for one provider.
 * Never throws — returns `{ ok: true, level, tiers: { fiveHour, weekly } }`
 * (null-filled when a window is absent) or `{ ok: false, error }`.
 *
 * @param {{provider: object, resolveRef?: Function, fetch?: Function,
 *          timeoutMs?: number, now?: () => number}} opts
 */
export async function probe({ provider, resolveRef, fetch, timeoutMs, now }) {
  const resolve = resolveRef ?? defaultResolveRef;
  // 依赖（resolveRef）抛错也要走「不抛出」契约：返回 { ok:false, error } 而不是 reject
  let apiKey;
  try {
    apiKey = resolve(provider?.apiKeyRef);
  } catch (err) {
    return { ok: false, error: `apiKeyRef resolution failed: ${err?.message ?? err}` };
  }
  if (!apiKey) return { ok: false, error: 'missing API key (apiKeyRef unresolved)' };
  const res = await probeGlmQuota({
    baseUrl: provider?.baseUrl,
    apiKey,
    ...(fetch ? { fetch } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    now,
  });
  if (!res.ok) return { ok: false, error: res.error ?? 'unknown error', ...meta(res) };
  return {
    ok: true,
    level: typeof res.level === 'string' ? res.level : null,
    tiers: {
      fiveHour: res.tiers?.fiveHour ?? null,
      weekly: res.tiers?.weekly ?? null,
    },
    ...meta(res),
  };
}

function meta(res) {
  const extra = {};
  if (res.status !== undefined) extra.status = res.status;
  if (res.retryAfterMs !== undefined) extra.retryAfterMs = res.retryAfterMs;
  if (res.authFailed !== undefined) extra.authFailed = res.authFailed;
  return extra;
}
