// DashScope (Alibaba Cloud Bailian) quota driver (active-probe source).
//
// Thin adapter over the legacy `src/ops/aliyun-bss.js` helper, exposing the
// unified driver contract `{ isConfigured, resolveQuotaBase, probe }`. Aliyun
// AK refs live under `provider.quota.{balanceAccessKeyIdRef,
// balanceAccessKeySecretRef}` (legacy flat form supported for compat).
// Loaded lazily via registry.loadQuotaDriver — never imported statically.

import { BSS_API_BASE, probeAliyunBalance } from '../../ops/aliyun-bss.js';
import { resolveRef as defaultResolveRef } from '../../config.js';

function akRefs(provider) {
  return {
    id: provider?.quota?.balanceAccessKeyIdRef ?? provider?.balanceAccessKeyIdRef ?? null,
    secret: provider?.quota?.balanceAccessKeySecretRef ?? provider?.balanceAccessKeySecretRef ?? null,
  };
}

/** True only when both Aliyun AK refs are declared and resolve to non-empty strings. */
export function isConfigured(provider, { resolveRef } = {}) {
  const resolve = resolveRef ?? defaultResolveRef;
  const { id, secret } = akRefs(provider);
  return Boolean(id && secret && resolve(id) && resolve(secret));
}

/** BSS QueryAccountBalance endpoint origin (constant). */
export function resolveQuotaBase() {
  return BSS_API_BASE;
}

/**
 * Probe the Bailian display-slot balance via BSS QueryAccountBalance.
 * Never throws — returns `{ ok: true, balance, isAvailable }` or
 * `{ ok: false, error }`.
 *
 * @param {{provider: object, resolveRef?: Function, fetch?: Function,
 *          timeoutMs?: number}} opts
 */
export async function probe({ provider, resolveRef, fetch, timeoutMs }) {
  const resolve = resolveRef ?? defaultResolveRef;
  const { id, secret } = akRefs(provider);
  // 依赖（resolveRef）抛错也要走「不抛出」契约：返回 { ok:false, error } 而不是 reject
  let accessKeyId;
  let accessKeySecret;
  try {
    accessKeyId = id ? resolve(id) : null;
    accessKeySecret = secret ? resolve(secret) : null;
  } catch (err) {
    return { ok: false, error: `aliyun access key resolution failed: ${err?.message ?? err}` };
  }
  if (!accessKeyId || !accessKeySecret) {
    return { ok: false, error: 'missing aliyun access key (balanceAccessKeyIdRef/balanceAccessKeySecretRef unresolved)' };
  }
  const res = await probeAliyunBalance({
    accessKeyId,
    accessKeySecret,
    ...(fetch ? { fetch } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  if (!res.ok) return { ok: false, error: res.error ?? 'unknown error' };
  return {
    ok: true,
    balance: res.balance,
    isAvailable: Number(res.balance?.total) > 0,
  };
}
