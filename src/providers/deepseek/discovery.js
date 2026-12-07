// DeepSeek provider discovery driver.
//
// Pure capability module: zero imports from the gateway/monitor/ops layers,
// from src/ops/jobs/model-guard.js (avoids the circular import when
// model-guard.js lazily loads drivers), or from sibling drivers. familyDef
// mirrors the `deepseek` entry of FAMILIES in model-guard.js; detectRetired
// preserves the exact official-/models comparison extracted from
// model-guard.js L289-L315.

/** familyDef: models.dev provider id, model id pattern (single capture
 *  group family: v4-pro / v4-flash split via splitGroup), tier mapping.
 *  Frozen per PLAN.md §2.2. */
export const familyDef = Object.freeze({
  modelsdev: 'deepseek',
  pattern: /^deepseek-(v[\d.]+-pro|v[\d.]+-flash|flash|chat|reasoner)$/,
  tiers: Object.freeze({ pro: 'pro', flash: 'flash' }),
  // Single-capture-group family: v4-pro / v4-flash → version and tier split
  splitGroup: /^v([\d.]+)-(pro|flash)$/,
});

export const family = 'deepseek';
export const retireStrategy = 'models-list';

/** Detect retired deepseek models: the official GET /models list is
 *  authoritative — every deployed catalog id (including evergreen
 *  deepseek-flash, which classifies to null and must NOT be filtered out)
 *  is compared against it; absent ⇒ retired. Gentle by contract: one GET
 *  per provider, any failure (non-200, network, bad JSON) aborts detection
 *  for that provider without evidence. Returns
 *  [{family, model, providerId, evidence}]. */
export async function detectRetired({
  provider,
  universe,
  fetchImpl = fetch,
  resolveRef,
  skip = new Set(),
} = {}) {
  if (universe && !Object.hasOwn(universe, family)) return [];
  const deployed = (provider?.models ?? []).map((m) => m);
  if (deployed.length === 0) return [];
  const apiKey = resolveRef?.(provider.apiKeyRef);
  if (!apiKey) return [];
  const modelsUrl = provider.baseUrl.replace(/\/chat\/completions$/, '/models');
  let liveIds;
  try {
    const resp = await fetchImpl(modelsUrl, { headers: { authorization: `Bearer ${apiKey}` } });
    if (!resp.ok) return [];
    const json = await resp.json();
    if (!Array.isArray(json?.data)) return [];
    if (json.data.some((m) => typeof m?.id !== 'string' || m.id.trim().length === 0)) return [];
    liveIds = new Set(json.data.map((m) => m.id));
  } catch {
    return []; // probe failure must not affect other detection
  }
  const retired = [];
  for (const m of deployed) {
    if (skip.has(m) || skip.has(`${family}/${m}`)) continue;
    if (!liveIds.has(m)) {
      retired.push({ family, model: m, providerId: provider.id, evidence: `absent from official /models (${modelsUrl})` });
    }
  }
  return retired;
}
