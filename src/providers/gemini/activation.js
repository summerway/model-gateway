// Gemini (Antigravity subscription) activation driver (delegated mode, no
// token sentinel).
//
// The gateway process NEVER issues activation HTTP itself: the Mac collector
// CLI pulls claims (/internal/activator/gemini/…) and runs the real `agy`
// print-mode request. This module holds only the pure decision helpers
// extracted from WindowActivator (MG77); the claim state machine stays in
// src/ops/jobs/window-activator.js (MG78). Gemini quota snapshots never enter
// routing — here they only gate activation.

import { isTextModelForProvider } from '../shared/activation-model.js';
import { EFFORT_RANK, normalizeGeminiCliModel, parseAgyModelsOutput } from '../shared/agy-models.js';

export { parseAgyModelsOutput, normalizeGeminiCliModel };

// ── Delegated-mode metadata ─────────────────────────────────────────────────

/** The claim executor is the Mac collector CLI (~5min pull cadence). */
export const runner = 'collector-cli';
/** Claim id prefix handed out by the activator state machine. */
export const claimPrefix = 'gm';
/** agy one-shot turns are quick; claims expire at timeout + 30s. */
export const defaultCliTimeoutSec = 90;
/** Widen the natural claim window to cover one collector cycle (MG77: 330s). */
export const claimGraceSec = 330;
/** agy print mode has no max_tokens knob — usage is naturally tiny. */
export const includeMaxTokens = false;

// ── Eligible-model predicate ────────────────────────────────────────────────

/** A Gemini id usable for the one-shot activation request: must start with
 *  `gemini-`, must not be an orchestrator or an obvious non-text family
 *  (image/imagen/veo/embedding/tts/audio), and both the full id and its
 *  effort-suffix-stripped base must be text models (local provider.modelDefs
 *  check unconditional, models.dev type/modality check when pricing is
 *  available). */
export function isEligibleGeminiActivationModel(id, provider, pricing) {
  if (typeof id !== 'string' || !id.startsWith('gemini-')) return false;
  if (/-orchestrator(?:-|$)/i.test(id)) return false;
  if (/-(?:image|imagen|veo|embedding|tts|audio)(?:-|$)/i.test(id)) return false;
  const { baseId } = normalizeGeminiCliModel(id);
  return isTextModelForProvider(provider, id, pricing) && isTextModelForProvider(provider, baseId, pricing);
}

// ── Quota-cap gating (delegated result intake) ─────────────────────────────

/** Subscription-level quota exhaustion (usage-limit copy). */
export function isQuotaCapFailure(outcome) {
  if (!outcome || outcome.ok) return false;
  return /usage limit/i.test(String(outcome.error ?? ''));
}

// ── Five-hour window observation (snapshot-driven) ──────────────────────────

/** Authoritative 5h reset from the observed quota snapshot (window only ever
 *  opens on real usage; 1970/missing has been normalized to null → no
 *  anchor), else the activator's own queued local anchor. Mirrors
 *  WindowActivator.#providerFiveHourReset gemini branch verbatim. Returns
 *  {resetMs, resetsAt, src} or null. */
export function readFiveHourReset({ provider, st = {}, observedQuota, now, anchorDedupMs = 90_000 }) {
  const t = now;
  const snap = observedQuota?.latest?.(provider.id, { now });
  const fh = snap?.fiveHour;
  const extMs = fh?.resetsAt ? Date.parse(fh.resetsAt) : NaN;
  if (Number.isFinite(extMs) && extMs > 0
      && (extMs > t || extMs > (st.lastResetHandledMs ?? -Infinity) + anchorDedupMs)) {
    return { resetMs: extMs, resetsAt: fh.resetsAt, src: 'external' };
  }
  const local = st.queuedReset;
  if (local && local.resetMs > t) {
    return { resetMs: local.resetMs, resetsAt: local.resetsAt, src: local.src ?? 'local' };
  }
  return null;
}

/** Subscription-level cap: weekly bucket usedPercent >= 100, or the 5h bucket
 *  flagged disabled (the official shape right after the weekly cap trips —
 *  two shapes, one suppression). Mirrors WindowActivator.#capFor gemini
 *  branch. Returns {tier, usedPercent, resetMs, resetsAt} or null. */
export function readQuotaCap({ provider, observedQuota, now }) {
  const snap = observedQuota?.latest?.(provider.id, { now });
  const weekly = snap?.weekly;
  const fiveHour = snap?.fiveHour;
  const weeklyFull = typeof weekly?.usedPercent === 'number' && weekly.usedPercent >= 100;
  if (!weeklyFull && fiveHour?.disabled !== true) return null;
  const resetMs = Date.parse(weekly?.resetsAt ?? '');
  const hasReset = Number.isFinite(resetMs) && resetMs > 0;
  return {
    tier: 'weekly',
    usedPercent: typeof weekly?.usedPercent === 'number' ? weekly.usedPercent : null,
    resetMs: hasReset ? resetMs : 0,
    resetsAt: hasReset ? weekly.resetsAt : null,
  };
}

/** Bootstrap arming: the chain has no anchor at all (never opened, or a
 *  restart with no replayable events) AND the fresh snapshot shows the 5h
 *  window not open AND the weekly cap is not exhausted → arm a now-anchor
 *  for the next collector claim. Windows only open on real usage: without
 *  bootstrap the chain would never see an external anchor (the collector is
 *  read-only). Mirrors WindowActivator tick lines 295–299. */
export function shouldBootstrap({ provider, st = {}, observedQuota, cap, now }) {
  const snap = observedQuota?.latest?.(provider.id, { now });
  return Boolean(!st.pendingReset && !st.queuedReset && !st.activating && !cap
    && snap && !snap.stale && !snap.fiveHour?.resetsAt);
}

/** On a successful activation (or give-up rescheduling), retain the locally
 *  derived next-window anchor in the activator's own state (the quota probe
 *  knows nothing about the gemini pseudo-provider); keep the larger of the
 *  two. Mirrors WindowActivator #finishActivation gemini branch. */
export function retainLocalAnchor({ st, anchorMs }) {
  if (!st.queuedReset || anchorMs > st.queuedReset.resetMs) {
    st.queuedReset = { resetMs: anchorMs, resetsAt: new Date(anchorMs).toISOString(), src: 'local' };
  }
}

// ── Activation model selection / validation (cli-catalog channel) ──────────

/** Cheapest eligible model from the `agy models` catalog: rank by
 *  input+output cost of the effort-stripped base id, then effort rank, then
 *  lexical id. With no catalog (or no pricing for any eligible candidate) it
 *  NEVER guesses blindly — the configured fallbackModel is returned only
 *  when it is itself eligible (and present in the eligible list when the
 *  catalog is non-empty); otherwise null. */
export function selectModel({ provider, pricing, cliModels } = {}) {
  const fallback = provider?.activation?.fallbackModel ?? null;
  const pricingLoaded = Boolean(pricing && !pricing.lastError
    && ((pricing.byModel?.size ?? 0) > 0 || (pricing.types?.size ?? 0) > 0));
  const fallbackValid = (eligibleList) => {
    if (!fallback || !isEligibleGeminiActivationModel(fallback, provider, pricing)) return false;
    if (Array.isArray(eligibleList) && !eligibleList.includes(fallback)) return false;
    if (eligibleList === null && pricingLoaded) {
      const { baseId } = normalizeGeminiCliModel(fallback);
      const type = pricing.typeFor?.(baseId);
      if (!(pricing.costFor?.(baseId) || pricing.nameFor?.(baseId) || type != null || pricing.modalitiesFor?.(baseId)?.length)) return false;
      if (type != null && type !== 'chat' && type !== 'text') return false;
    }
    return true;
  };
  if (!Array.isArray(cliModels) || cliModels.length === 0) {
    return { model: fallbackValid(null) ? fallback : null, reason: 'cli_catalog_unavailable' };
  }
  const eligible = cliModels.filter((id) => isEligibleGeminiActivationModel(id, provider, pricing));
  const priced = [];
  for (const id of eligible) {
    const { baseId, effort } = normalizeGeminiCliModel(id);
    const cost = pricing?.costFor?.(baseId) ?? pricing?.costFor?.(id);
    if (cost != null) priced.push({ id, effort, price: (cost.input ?? 0) + (cost.output ?? 0) });
  }
  if (priced.length > 0) {
    priced.sort((a, b) => (a.price - b.price)
      || ((EFFORT_RANK[a.effort] ?? 99) - (EFFORT_RANK[b.effort] ?? 99))
      || a.id.localeCompare(b.id));
    return { model: priced[0].id, reason: 'cheapest_low_effort' };
  }
  // No eligible candidate carries pricing: never guess blindly.
  return { model: fallbackValid(eligible) ? fallback : null, reason: 'pricing_unavailable' };
}

/** Validate an explicitly configured activation model: must be an eligible
 *  Gemini text model, and must appear in the CLI catalog when the collector
 *  published a non-empty one. */
export function validateModel({ provider, model, pricing, cliModels } = {}) {
  if (!model || typeof model !== 'string') return { valid: false, reason: 'missing model' };
  if (!isEligibleGeminiActivationModel(model, provider, pricing)) {
    return { valid: false, reason: 'model is not an eligible Gemini text model' };
  }
  if (Array.isArray(cliModels) && cliModels.length > 0 && !cliModels.includes(model)) {
    return {
      valid: false,
      reason: 'model not in CLI catalog',
      availableSample: cliModels
        .filter((id) => isEligibleGeminiActivationModel(id, provider, pricing))
        .slice(0, 8),
    };
  }
  return { valid: true };
}
