// Claude subscription quota driver (active-probe source).
//
// Thin adapter over the legacy `src/ops/claude-quota.js` helper, exposing the
// unified driver contract `{ isConfigured, resolveQuotaBase, probe }`. On
// success it additionally builds the unified `subBuckets[]` view from
// `tiers.weeklyModels` (per-model weekly windows) while keeping the legacy
// `weeklyModels` array for transitional compatibility.
// Loaded lazily via registry.loadQuotaDriver — never imported statically.

import { CLAUDE_API_BASE, probeClaudeUsage } from '../../ops/claude-quota.js';

/** True when the provider can be probed (needs a credential file mount). */
export function isConfigured(provider) {
  return Boolean(provider?.credentialFile);
}

/** Anthropic OAuth usage endpoint origin (constant). */
export function resolveQuotaBase() {
  return CLAUDE_API_BASE;
}

/** Model display name → dashboard-safe id slug ('Claude Opus 4.5' → 'claude-opus-4-5'). */
function slug(label) {
  return String(label ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Deterministic sub-bucket ids: duplicate normalized ids get -2/-3/... suffixes
 *  so two distinct labels never collide on the same id (order-stable). */
function disambiguateIds(buckets) {
  const seen = new Map();
  return buckets.map((bucket) => {
    const n = (seen.get(bucket.id) ?? 0) + 1;
    seen.set(bucket.id, n);
    return n === 1 ? bucket : { ...bucket, id: `${bucket.id}-${n}` };
  });
}

/**
 * Probe one Claude provider's subscription usage (credentials re-read on
 * every call; the gateway never writes/refreshes the token file).
 * Never throws — returns `{ ok: true, level: null, tiers, ... }` with
 * `tiers.subBuckets` derived from `weeklyModels`, or `{ ok: false, error }`.
 *
 * @param {{provider: object, fetch?: Function, fs?: object,
 *          timeoutMs?: number, now?: Function}} opts
 */
export async function probe({ provider, fetch, fs, timeoutMs, now }) {
  const res = await probeClaudeUsage({
    credentialFile: provider?.credentialFile,
    ...(fetch ? { fetch } : {}),
    ...(fs ? { fs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(now ? { now } : {}),
  });
  if (!res.ok) return {
    ok: false,
    error: res.error ?? 'unknown error',
    ...(res.status !== undefined ? { status: res.status } : {}),
    ...(res.retryAfterMs !== undefined ? { retryAfterMs: res.retryAfterMs } : {}),
  };
  const tiers = { ...res.tiers };
  const weeklyModels = res.tiers?.weeklyModels;
  if (Array.isArray(weeklyModels) && weeklyModels.length > 0) {
    tiers.subBuckets = disambiguateIds(weeklyModels.map((m) => {
      const label = typeof m.name === 'string' ? m.name : String(m.model ?? '');
      return {
        id: slug(label) || 'model',
        label,
        fiveHour: null,
        weekly: {
          usedPercent: m.usedPercent ?? null,
          resetsAt: m.resetsAt ?? null,
          resetMs: m.resetMs ?? null,
        },
      };
    }));
  }
  return {
    ok: true,
    level: null, // Claude usage endpoint exposes no plan/tier field
    tiers,
    ...(res.status !== undefined ? { status: res.status } : {}),
  };
}
