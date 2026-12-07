// GLM activation driver (direct mode).
//
// One minimal in-process POST to the provider's chat-completions endpoint
// opens a fresh 5h window. Extracted verbatim from
// WindowActivator.#activateViaGlm (MG77); the window state machine that calls
// this lives in src/ops/jobs/window-activator.js (MG78). Zero imports beyond
// the shared pricing-catalog model selector — never from gateway/monitor or
// sibling drivers.

import { selectPricingCatalogModel, validatePricingCatalogModel } from '../shared/activation-model.js';

/** Send the single minimal activation request. The gateway process resolves
 *  the provider apiKeyRef (via the injected resolver) and POSTs exactly one
 *  chat-completions call with stream:false; the whole call is bounded by an
 *  AbortController timeout. Returns {ok:true,status,durationMs} on HTTP 2xx,
 *  {ok:false,status,error,durationMs} on HTTP error, or {ok:false,error} on
 *  abort/network failure. */
export async function activate({
  provider,
  model,
  prompt,
  maxTokens,
  timeoutMs,
  fetch = globalThis.fetch,
  resolveRef,
} = {}) {
  const apiKey = resolveRef?.(provider?.apiKeyRef);
  if (!apiKey) {
    return { ok: false, error: 'missing API key (apiKeyRef unresolved)' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const resp = await fetch(provider.baseUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        stream: false,
      }),
      signal: controller.signal,
    });
    if (resp.ok) {
      return { ok: true, status: resp.status, durationMs: Date.now() - startedAt };
    }
    const text = await resp.text().catch(() => '');
    return {
      ok: false,
      status: resp.status,
      error: `HTTP ${resp.status}: ${text.slice(0, 300)}`,
      durationMs: Date.now() - startedAt,
    };
  } catch (e) {
    return { ok: false, error: e?.name === 'AbortError' ? 'timeout' : (e?.message ?? String(e)) };
  } finally {
    clearTimeout(timer);
  }
}

/** Subscription-level quota exhaustion (weekly/monthly cap, GLM code 1310 or
 *  the Chinese "已达到…上限" copy). Such failures are not retriable — the
 *  caller marks the window handled and waits for the quota reset. */
export function isQuotaCapFailure(outcome) {
  if (!outcome || outcome.ok) return false;
  const err = String(outcome.error ?? '');
  return /"code"\s*:\s*"1310"/.test(err) || /已达到.{0,16}上限/.test(err);
}

/** Cheapest eligible text model from the provider config/models.dev catalog. */
export function selectModel(opts = {}) {
  return selectPricingCatalogModel(opts);
}

/** Validate an explicitly configured activation model. */
export function validateModel(opts = {}) {
  return validatePricingCatalogModel(opts);
}
