// GLM provider discovery driver.
//
// Pure capability module: zero imports from the gateway/monitor/ops layers,
// from src/ops/jobs/model-guard.js (avoids the circular import when
// model-guard.js lazily loads drivers), or from sibling drivers. familyDef
// mirrors the `glm` entry of FAMILIES in model-guard.js (single source of
// truth stays there until MG93 retires it); detectRetired preserves the
// exact 1-token probe semantics extracted from model-guard.js L318-L350.

/** familyDef: models.dev provider ids, model id pattern (capture 1=version,
 *  2=tier variant), tier mapping ('' → base). Frozen per PLAN.md §2.2. */
export const familyDef = Object.freeze({
  // Subscription-plan fallback sources (in order; never override a model
  // already recorded under the main source): 2026-11-23 GLM-5.4 shipped to
  // Coding Plan before the metered zai API, so models.dev listed it only
  // under zai-coding-plan / zhipuai-coding-plan with cost 0/0.
  modelsdev: 'zai',
  planModelsdev: Object.freeze(['zai-coding-plan', 'zhipuai-coding-plan']),
  pattern: /^glm-(\d+(?:\.\d+)?)(?:-(flash|flashx|air|turbo|v))?$/,
  tiers: Object.freeze({ '': 'base', flash: 'flash' }),
});

export const family = 'glm';
export const retireStrategy = 'probe-1tok';

/** Local classifyModel fallback (glm-only slice of model-guard's
 *  classifyModel): model id → {family, version, tier} or null for
 *  untracked variants. Only used when the caller does not inject
 *  classifyModel. */
function classifyGlm(modelId) {
  const m = familyDef.pattern.exec(modelId);
  if (!m) return null;
  const groups = m.slice(1).filter((g) => g !== undefined && g !== '');
  if (groups.length === 0) return null;
  const version = groups[0].replace(/-/g, '.');
  if (!/^[\d.]+$/.test(version)) return null; // evergreen ids carry no version
  const tname = groups.length > 1 ? groups[1] : '';
  const tier = familyDef.tiers[tname];
  if (tier === undefined) return null; // untracked variant (flashx/air/turbo/v)
  return { family, version: Number(version), tier };
}

/** Detect retired glm models. GLM's official model list is unreliable
 *  (retired ids stay listed but are silently remapped), so each deployed
 *  glm model gets exactly ONE minimal 1-token probe; a hard 400/404/410/503
 *  or a response `model` drift marks it retired. Gentle by contract: single
 *  request per model, errors skipped, never throws.
 *  Returns [{family, model, providerId, evidence}]. */
export async function detectRetired({
  provider,
  fetchImpl = fetch,
  resolveRef,
  events,
  skip = new Set(),
  classifyModel,
} = {}) {
  const retired = [];
  const classify = classifyModel ?? classifyGlm;
  const glmModels = (provider?.models ?? []).filter((m) => {
    const cls = classify(m);
    return cls && cls.family === family;
  });
  if (glmModels.length === 0) return retired;
  const apiKey = resolveRef?.(provider.apiKeyRef);
  if (!apiKey) return retired;
  for (const mid of glmModels) {
    if (skip.has(mid) || skip.has(`glm/${mid}`)) continue;
    try {
      const resp = await fetchImpl(provider.baseUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: mid, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false }),
      });
      if (resp.status === 400 || resp.status === 404 || resp.status === 410 || resp.status === 503) {
        retired.push({ family, model: mid, providerId: provider.id, evidence: `probe HTTP ${resp.status}` });
        continue;
      }
      if (!resp.ok) continue; // other statuses (429/5xx) are not retire evidence
      const json = await resp.json().catch(() => null);
      const served = json?.model ?? mid;
      if (served !== mid) {
        retired.push({ family, model: mid, providerId: provider.id, evidence: `silently remapped to ${served}` });
        events?.record('model_guard_retired', { family, model: mid, served });
      }
    } catch {
      continue;
    }
  }
  return retired;
}
