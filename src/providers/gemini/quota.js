// Gemini (Google AI subscription) quota driver (observed-push source).
//
// Gemini quota is pushed by the Mac collector (`agy -p /usage`) and stored
// raw; this module only normalizes the stored snapshot into the unified
// quota view. It MUST NOT export `probe` (enforced by validateQuotaModule):
// quota never enters QuotaProbe polling and never affects routing.
// Zero imports from src/gateway/ or src/ops/ — pure data mapping.

/** Group display name → dashboard-safe id slug ('Claude and GPT models' → 'claude-and-gpt-models'). */
function slug(label) {
  return String(label ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Deterministic sub-bucket ids: duplicate normalized ids get -2/-3/... suffixes
 *  so two distinct group labels never collide on the same id (order-stable). */
function disambiguateIds(buckets) {
  const seen = new Map();
  return buckets.map((bucket) => {
    const n = (seen.get(bucket.id) ?? 0) + 1;
    seen.set(bucket.id, n);
    return n === 1 ? bucket : { ...bucket, id: `${bucket.id}-${n}` };
  });
}

/**
 * Normalize a stored raw Antigravity quota snapshot into the unified
 * driver quota view.
 *
 * @param {{fiveHour?: object|null, weekly?: object|null, groups?: Array,
 *          level?: string|null, account?: string, fetchedAt?: string,
 *          stale?: boolean}} rawSnapshot stored snapshot (validateAntigravityQuota output)
 * @param {object} [manifest] gemini driver manifest (plan.normalize)
 * @returns {{ok: boolean, level: string|null, tiers: object, account?: string,
 *           fetchedAt: string|null, stale: boolean}}
 */
export function normalizeObservedQuota(rawSnapshot, manifest) {
  const raw = rawSnapshot ?? {};
  const groups = Array.isArray(raw.groups) ? raw.groups : [];
  const subBuckets = disambiguateIds(groups.map((g) => ({
    id: slug(g?.name) || 'group',
    label: g?.name ?? '',
    fiveHour: g?.fiveHour ?? null,
    weekly: g?.weekly ?? null,
  })));
  const level = manifest?.plan?.normalize
    ? manifest.plan.normalize(raw.level)
    : (raw.level ?? null);
  return {
    ok: true,
    level: typeof level === 'string' && level.trim() !== '' ? level : null,
    tiers: {
      fiveHour: raw.fiveHour ?? null,
      weekly: raw.weekly ?? null,
      ...(subBuckets.length ? { subBuckets } : {}),
      ...(groups.length ? { groups } : {}),
    },
    ...(raw.account ? { account: raw.account } : {}),
    fetchedAt: raw.fetchedAt ?? null,
    stale: raw.stale === true,
  };
}
