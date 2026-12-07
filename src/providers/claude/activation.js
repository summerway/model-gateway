// Claude (Anthropic subscription) activation driver (delegated mode with
// token sentinel).
//
// The gateway process NEVER issues activation HTTP itself: a host-side CLI
// executor pulls claims (/internal/activator/claude/…) and reports results.
// This module holds only the pure decision helpers extracted from
// WindowActivator (MG77); the claim state machine itself stays in
// src/ops/jobs/window-activator.js (MG78). Claude credentials are strictly
// read-only: every access goes through the injected readCreds, never a write.

import { isTextModelForProvider } from '../shared/activation-model.js';

// ── Delegated-mode metadata ─────────────────────────────────────────────────

/** The claim executor runs on the host (sidecar CLI runner polling loop). */
export const runner = 'host-cli';
/** Claim id prefix handed out by the activator state machine. */
export const claimPrefix = 'cl';
/** Claude CLI turns can be slow; claims expire at timeout + 30s. */
export const defaultCliTimeoutSec = 180;
/** Claude sidecar polls fast (~20s) — no extra natural-window widening. */
export const claimGraceSec = 0;
/** Claude claims carry maxTokens for the CLI one-shot prompt. */
export const includeMaxTokens = true;

// ── Quota-cap gating (delegated result intake) ─────────────────────────────

/** Subscription-level quota exhaustion (Anthropic "usage limit" copy). */
export function isQuotaCapFailure(outcome) {
  if (!outcome || outcome.ok) return false;
  return /usage limit/i.test(String(outcome.error ?? ''));
}

// ── Five-hour window observation ───────────────────────────────────────────

/** Authoritative 5h reset for this provider: the heartbeat observation
 *  stream first (future value, or a still-fresh past value within the
 *  anchor-dedup window), then the locally derived anchor, then any stale
 *  external value. Mirrors WindowActivator.#providerFiveHourReset (non-gemini
 *  branch) verbatim. Returns {resetMs, resetsAt, src} or null. */
export function readFiveHourReset({ provider, st = {}, quotaProbe, now, anchorDedupMs = 90_000 }) {
  const t = now;
  const known = quotaProbe?.fiveHourObservation?.(provider.id)
    ?? quotaProbe?.lastFiveHourReset?.(provider.id);
  if (known && (known.resetMs > t || known.resetMs > (st.lastResetHandledMs ?? -Infinity) + anchorDedupMs)) {
    return { resetMs: known.resetMs, resetsAt: known.resetsAt, src: 'external' };
  }
  const local = quotaProbe?.bestFiveHourReset?.(provider.id);
  if (local && local.resetMs > t) return { resetMs: local.resetMs, resetsAt: local.resetsAt, src: 'local' };
  if (known) return { resetMs: known.resetMs, resetsAt: known.resetsAt, src: 'external' };
  return null;
}

/** Subscription-level (weekly) cap lookup; returns the probe's cap object or
 *  null. Mirrors WindowActivator.#capFor (non-gemini branch). */
export function readQuotaCap({ provider, quotaProbe, now }) {
  return quotaProbe?.subscriptionQuotaCap?.(provider.id, now) ?? null;
}

/** Claude never bootstraps an anchor: a subscription with no observed window
 *  simply has nothing to activate until real usage opens one. */
export function shouldBootstrap() {
  return false;
}

/** On a successful activation, retain the locally derived next-window anchor
 *  into the quota probe (bestFiveHourReset takes the larger of the two). */
export function retainLocalAnchor({ provider, quotaProbe, anchorMs }) {
  quotaProbe?.retainActivationAnchor?.(provider.id, { resetMs: anchorMs });
}

// ── Activation model selection / validation (cli-catalog channel) ──────────

/** Cheapest claude-* text model: from the CLI catalog when the executor
 *  published one, else the provider config list; the activation fallbackModel
 *  is the last resort. Unknown-cost candidates rank after known-cost ones
 *  (order preserved on ties). */
export function selectModel({ provider, pricing, cliModels } = {}) {
  const pool = Array.isArray(cliModels) && cliModels.length > 0 ? cliModels : (provider?.models ?? []);
  let best = null;
  let bestPrice = null;
  for (const id of pool) {
    if (!id.startsWith('claude-')) continue;
    if (!isTextModelForProvider(provider, id, pricing)) continue;
    const cost = pricing?.costFor?.(id);
    const price = cost == null ? null : (cost.input ?? 0) + (cost.output ?? 0);
    if (best === null || (price !== null && (bestPrice === null || price < bestPrice))) {
      best = id;
      bestPrice = price;
    }
  }
  if (best !== null) {
    return { model: best, reason: bestPrice !== null ? 'cheapest_priced' : 'first_unpriced_fallback' };
  }
  const fallback = provider?.activation?.fallbackModel ?? null;
  if (fallback && fallback.startsWith('claude-')
      && isTextModelForProvider(provider, fallback, pricing)
      && !(Array.isArray(cliModels) && cliModels.length > 0 && !cliModels.includes(fallback))) {
    return { model: fallback, reason: 'fallback_model' };
  }
  return { model: null, reason: 'no_eligible_text_model' };
}

/** Validate an explicitly configured activation model: must be a text model
 *  by the shared predicate, and must appear in the CLI catalog when the
 *  executor published a non-empty one. */
export function validateModel({ provider, model, pricing, cliModels } = {}) {
  if (!model || typeof model !== 'string') return { valid: false, reason: 'missing model' };
  if (!isTextModelForProvider(provider, model, pricing)) return { valid: false, reason: 'non-text model' };
  if (Array.isArray(cliModels) && cliModels.length > 0 && !cliModels.includes(model)) {
    return { valid: false, reason: 'model not in CLI catalog', availableSample: cliModels.slice(0, 8) };
  }
  return { valid: true };
}

// ── Token sentinel (supportsTokenSentinel: true) ────────────────────────────

/** Reactive auth-failure trigger: quota-probe auth errors (401/403) and the
 *  claude-quota preflight "access token expired" copy. */
export function isAuthError(message) {
  return /auth failed \(HTTP 40[13]\)|access token expired/i.test(String(message ?? ''));
}

/** Token sentinel evaluation. Proactive (expiresAt near/at) or reactive
 *  (probe auth error — server-side revocation / clock drift can leave the
 *  file looking fresh). Returns {due:true, trigger, expiresAtMs} or
 *  {due:false, reason}. Mirrors WindowActivator.#claudeTokenDue verbatim,
 *  with credentials read via the injected readCreds (read-only). */
export function checkTokenDue({ provider, st, tok, quotaProbe, readCreds, marginMs, now }) {
  const t = now;
  if (tok.nextAttemptAt > t) return { due: false, reason: 'backoff' };
  const creds = readCreds(provider.credentialFile);
  let expiresAtMs = null;
  if (creds.ok && creds.expiresAt !== null) {
    expiresAtMs = creds.expiresAt;
    if (creds.expiresAt <= t) return { due: true, trigger: 'expired', expiresAtMs };
    if (marginMs > 0 && creds.expiresAt - t <= marginMs) {
      return { due: true, trigger: 'margin', expiresAtMs };
    }
  }
  // Reactive: probe auth-class failure (direct state read first, then the
  // snapshot form for state-less probes).
  const lastError = quotaProbe?.state?.get?.(provider.id)?.lastError
    ?? quotaProbe?.snapshot?.()[provider.id]?.lastError
    ?? null;
  if (isAuthError(lastError)) return { due: true, trigger: 'auth_error', expiresAtMs };
  if (!creds.ok) return { due: false, reason: 'credentials unreadable' };
  return { due: false, reason: expiresAtMs === null ? 'no expiresAt' : 'fresh' };
}

/** Token-refresh result intake. CLI rc 0 + credentials expiresAt advanced →
 *  success; CLI lazy refresh (margin/expired trigger, token not yet rotated) →
 *  re-arm at the real expiry, not a failure; rc != 0, or auth_error trigger
 *  without an expiresAt advance → backoff (never gives up: a 401 window never
 *  heals without rotation). Updates the caller-owned tok state and returns
 *  { eventPayload, ok, refreshed } — the state machine records the event.
 *  Semantics mirror WindowActivator.#finishTokenRefresh. */
export function finishTokenRefresh({ provider, claim, outcome, tok, readCreds, backoffMsFn, now }) {
  const t = now;
  const base = {
    providerId: provider.id,
    trigger: claim.trigger,
    ...(typeof outcome?.durationMs === 'number' ? { durationMs: outcome.durationMs } : {}),
  };
  if (outcome?.ok !== true) {
    tok.failures += 1;
    tok.nextAttemptAt = t + backoffMsFn(tok.failures);
    return {
      eventPayload: {
        ...base,
        ok: false,
        ...(typeof outcome?.error === 'string' && outcome.error ? { error: outcome.error.slice(0, 300) } : {}),
      },
      ok: false,
    };
  }
  const creds = readCreds(provider.credentialFile);
  const after = creds.ok ? creds.expiresAt : null;
  const advanced = after !== null && (claim.tokenExpiresAtMs === null || after > claim.tokenExpiresAtMs);
  if (advanced) {
    tok.failures = 0;
    tok.nextAttemptAt = 0;
    tok.lastRefreshAtMs = t;
    return {
      eventPayload: {
        ...base,
        ok: true,
        expiresAt: new Date(after).toISOString(),
      },
      ok: true,
      refreshed: true,
    };
  }
  if (claim.trigger === 'margin' || claim.trigger === 'expired') {
    // CLI lazy refresh: token not rotated yet (not expired) → not a failure;
    // re-arm the next claim at the real expiry point.
    tok.failures = 0;
    tok.nextAttemptAt = after !== null ? Math.max(after, t) : t + backoffMsFn(1);
    return {
      eventPayload: {
        ...base,
        ok: true,
        refreshed: false,
        note: 'cli lazy refresh: token not rotated (not yet expired), re-armed at expiry',
      },
      ok: true,
      refreshed: false,
    };
  }
  // auth_error trigger with rc 0 but unchanged credentials: treat as a
  // failure (anti-loop).
  tok.failures += 1;
  tok.nextAttemptAt = t + backoffMsFn(tok.failures);
  return {
    eventPayload: {
      ...base,
      ok: false,
      error: 'cli reported ok but credentials expiresAt did not advance',
    },
    ok: false,
  };
}

/** Token sentinel snapshot (claude card / troubleshooting): credential
 *  expiry, sentinel state, backoff bookkeeping. Mirrors
 *  WindowActivator.#tokenRefreshSnapshot. */
export function tokenSnapshot({ provider, st, tok, readCreds, marginSec, now }) {
  const t = now;
  const creds = readCreds(provider.credentialFile);
  const expiresAtMs = creds.ok ? creds.expiresAt : null;
  const marginMs = marginSec * 1000;
  let state;
  if (st.activating && st.claim?.kind === 'token-refresh') state = 'refreshing';
  else if (tok.nextAttemptAt > t) state = 'backoff';
  else if (expiresAtMs === null) state = creds.ok ? 'unknown' : 'unreadable';
  else if (expiresAtMs - t <= marginMs || expiresAtMs <= t) state = 'due';
  else state = 'fresh';
  return {
    marginSec,
    expiresAt: expiresAtMs !== null ? new Date(expiresAtMs).toISOString() : null,
    state,
    failures: tok.failures,
    nextAttemptAt: tok.nextAttemptAt > 0 ? new Date(tok.nextAttemptAt).toISOString() : null,
    lastRefreshAt: tok.lastRefreshAtMs ? new Date(tok.lastRefreshAtMs).toISOString() : null,
  };
}

/** Next reliable token-sentinel claim moment (ms): activation backoff first,
 *  then the expiry-minus-margin point; null when nothing reliable is known.
 *  Mirrors WindowActivator.#notDueWithNextClaimAt's token branch. */
export function nextTokenDueAtMs({ provider, tok, readCreds, marginSec, now }) {
  const t = now;
  if (tok?.nextAttemptAt > t) return tok.nextAttemptAt;
  const creds = readCreds(provider.credentialFile);
  const expiresAtMs = creds.ok ? creds.expiresAt : null;
  if (expiresAtMs !== null) {
    const dueMs = expiresAtMs - marginSec * 1000;
    if (dueMs > t) return dueMs;
  }
  return null;
}
