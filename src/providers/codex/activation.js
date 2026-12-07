// Codex (OpenAI subscription) activation driver (direct mode).
//
// One minimal request through the live registry runtime (OAuth-bound
// chatCompletions, originator fingerprint identical to proxied traffic).
// Extracted verbatim from WindowActivator.#activateViaCodex (MG77); the
// window state machine that calls this lives in
// src/ops/jobs/window-activator.js (MG78).

import { selectPricingCatalogModel, validatePricingCatalogModel } from '../shared/activation-model.js';

/** Send the single minimal activation request via the registry runtime.
 *  Returns {ok:true,status:200,durationMs} on success; on error
 *  {ok:false,status,error,durationMs} (timeout → error:'timeout'). */
export async function activate({ provider, model, prompt, maxTokens, timeoutMs, registry } = {}) {
  const entry = registry?.get?.(provider?.id);
  const runtime = entry?.runtime ?? entry;
  if (!runtime || typeof runtime.chatCompletions !== 'function') {
    return { ok: false, error: 'codex provider not available (registry miss or credentials not loaded)' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    await runtime.chatCompletions(
      {
        model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        stream: false,
      },
      { signal: controller.signal },
    );
    return { ok: true, status: 200, durationMs: Date.now() - startedAt };
  } catch (e) {
    const timeout = e?.name === 'AbortError';
    return {
      ok: false,
      status: e?.status ?? null,
      error: timeout
        ? 'timeout'
        : `${e?.name ?? 'error'}: ${e?.message ?? String(e)}`.slice(0, 300),
      durationMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Subscription-level quota exhaustion (ChatGPT "usage limit"). */
export function isQuotaCapFailure(outcome) {
  if (!outcome || outcome.ok) return false;
  return /usage limit/i.test(String(outcome.error ?? ''));
}

/** Cheapest eligible text model from the provider config/models.dev catalog. */
export function selectModel(opts = {}) {
  return selectPricingCatalogModel(opts);
}

/** Validate an explicitly configured activation model. */
export function validateModel(opts = {}) {
  return validatePricingCatalogModel(opts);
}
