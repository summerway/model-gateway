// provider-activation-drivers.test.js — MG77: unit tests for the four
// activation-capable provider drivers (glm/codex direct, claude/gemini
// delegated). All externals (fetch, registry runtime, quota probe, observed
// quota, credentials reader) are injected doubles; the drivers themselves are
// pure decision/request modules.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as glm from '../src/providers/glm/activation.js';
import * as codex from '../src/providers/codex/activation.js';
import * as claude from '../src/providers/claude/activation.js';
import * as gemini from '../src/providers/gemini/activation.js';
import { parseAgyModelsOutput } from '../src/providers/shared/agy-models.js';
import { WindowActivator } from '../src/ops/jobs/window-activator.js';

const here = dirname(fileURLToPath(import.meta.url));
const NOW = 1_790_000_000_000;

/** models.dev-shaped pricing store double. Unknown ids resolve null for
 *  costFor/typeFor/modalitiesFor/nameFor; byModel/types sizes feed the
 *  "pricing loaded" heuristics. */
function pricingStub({ costs = {}, types = {}, modalities = {}, lastError = null } = {}) {
  return {
    lastError,
    byModel: new Map(Object.entries(costs)),
    types: new Map(Object.entries(types)),
    costFor: (id) => costs[id] ?? null,
    typeFor: (id) => types[id] ?? null,
    modalitiesFor: (id) => modalities[id] ?? null,
    nameFor: () => null,
  };
}

const GLM_PROVIDER = {
  id: 'glm-1',
  baseUrl: 'https://glm.example/api/paas/v4/chat/completions',
  apiKeyRef: 'env:GLM_TEST_KEY',
  models: ['glm-4.7', 'glm-4.7-flash', 'glm-4.7-air'],
};

// ── GLM (direct) ────────────────────────────────────────────────────────────

test('glm activate: one direct POST with Bearer key and minimal body', async () => {
  let seen = null;
  const fetch = async (url, init) => {
    seen = { url, init };
    return { ok: true, status: 200, text: async () => '' };
  };
  const out = await glm.activate({
    provider: GLM_PROVIDER,
    model: 'glm-4.7',
    prompt: 'ping',
    maxTokens: 16,
    timeoutMs: 5000,
    fetch,
    resolveRef: () => 'sk-test',
  });
  assert.equal(out.ok, true);
  assert.equal(out.status, 200);
  assert.ok(Number.isFinite(out.durationMs) && out.durationMs >= 0);
  assert.equal(seen.url, GLM_PROVIDER.baseUrl);
  assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.headers['content-type'], 'application/json');
  assert.equal(seen.init.headers.authorization, 'Bearer sk-test');
  assert.deepEqual(JSON.parse(seen.init.body), {
    model: 'glm-4.7',
    messages: [{ role: 'user', content: 'ping' }],
    max_tokens: 16,
    stream: false,
  });
  assert.ok(seen.init.signal instanceof AbortSignal);
});

test('glm activate: HTTP error surfaces status and truncated body', async () => {
  const fetch = async () => ({
    ok: false,
    status: 429,
    text: async () => '{"error":{"code":"1310","message":"weekly cap"}}',
  });
  const out = await glm.activate({
    provider: GLM_PROVIDER, model: 'glm-4.7', prompt: 'p', maxTokens: 8,
    timeoutMs: 5000, fetch, resolveRef: () => 'k',
  });
  assert.equal(out.ok, false);
  assert.equal(out.status, 429);
  assert.match(out.error, /^HTTP 429: /);
  assert.match(out.error, /1310/);
  assert.ok(Number.isFinite(out.durationMs));
});

test('glm activate: timeout aborts into error "timeout"', async () => {
  const fetch = (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => {
      const e = new Error('This operation was aborted');
      e.name = 'AbortError';
      reject(e);
    });
  });
  const out = await glm.activate({
    provider: GLM_PROVIDER, model: 'glm-4.7', prompt: 'p', maxTokens: 8,
    timeoutMs: 25, fetch, resolveRef: () => 'k',
  });
  assert.deepEqual(out, { ok: false, error: 'timeout' });
});

test('glm activate: unresolved apiKeyRef short-circuits before any fetch', async () => {
  const out = await glm.activate({
    provider: GLM_PROVIDER, model: 'glm-4.7', prompt: 'p', maxTokens: 8,
    timeoutMs: 5000, fetch: async () => { throw new Error('must not fetch'); },
    resolveRef: () => null,
  });
  assert.deepEqual(out, { ok: false, error: 'missing API key (apiKeyRef unresolved)' });
});

test('glm isQuotaCapFailure: 1310 and Chinese cap copy, nothing else', () => {
  assert.equal(glm.isQuotaCapFailure(null), false);
  assert.equal(glm.isQuotaCapFailure({ ok: true }), false);
  assert.equal(glm.isQuotaCapFailure({ ok: false, error: 'rate limited' }), false);
  assert.equal(glm.isQuotaCapFailure({ ok: false, error: '{"error":{"code":"1310"}}' }), true);
  assert.equal(glm.isQuotaCapFailure({ ok: false, error: '已达到本周使用上限' }), true);
  assert.equal(glm.isQuotaCapFailure({ ok: false }), false);
});

test('glm selectModel/validateModel: pricing-catalog channel', () => {
  const provider = { models: ['glm-4.7', 'glm-4.7-flash', 'glm-4.7-air'] };
  const pricing = pricingStub({
    costs: {
      'glm-4.7': { input: 1, output: 2 },
      'glm-4.7-flash': { input: 0.1, output: 0.2 },
      'glm-4.7-air': { input: 0.5, output: 0.5 },
    },
  });
  assert.deepEqual(glm.selectModel({ provider, pricing }), { model: 'glm-4.7-flash', reason: 'cheapest_priced' });
  assert.deepEqual(glm.validateModel({ provider, model: 'glm-4.7-flash', pricing }), { valid: true });
  const loaded = pricingStub({ costs: { 'glm-4.7': { input: 1, output: 1 } } });
  assert.equal(glm.validateModel({ provider, model: 'glm-9.9', pricing: loaded }).valid, false);
  assert.equal(glm.validateModel({ provider, model: 'glm-9.9', pricing: loaded }).reason,
    'model not in provider models or models.dev catalog');
  // local modelDefs non-text rejection is unconditional (pricing may be null)
  const nonText = { models: ['glm-4.7'], modelDefs: { 'glm-4.7': ['image'] } };
  assert.deepEqual(glm.validateModel({ provider: nonText, model: 'glm-4.7', pricing: null }),
    { valid: false, reason: 'non-text model' });
});

test('pricing catalog selection falls back only to a text model', () => {
  const provider = { models: ['listed-image'], modelDefs: { 'listed-image': ['image'] }, activation: { fallbackModel: 'fallback-chat' } };
  const pricing = pricingStub({ types: { 'fallback-chat': 'chat', 'fallback-image': 'image' } });
  assert.deepEqual(glm.selectModel({ provider, pricing }), { model: 'fallback-chat', reason: 'fallback_model' });
  provider.activation.fallbackModel = 'fallback-image';
  assert.deepEqual(glm.selectModel({ provider, pricing }), { model: null, reason: 'no_eligible_text_model' });
});

// ── Codex (direct) ──────────────────────────────────────────────────────────

const CODEX_PROVIDER = { id: 'codex-1', models: ['gpt-5.2', 'gpt-5.2-codex'] };

function codexRegistry(chatCompletions, { wrap = true } = {}) {
  const runtime = { chatCompletions };
  return { get: (id) => (id === 'codex-1' ? (wrap ? { runtime } : runtime) : undefined) };
}

test('direct Codex activation is in flight for the catalog reload guard until it settles', async () => {
  const provider = { ...CODEX_PROVIDER, driver: 'codex', activation: { model: 'gpt-5.2' } };
  const { promise: started, resolve: markStarted } = Promise.withResolvers();
  const { promise: response, resolve: finish } = Promise.withResolvers();
  const activator = new WindowActivator({ providers: [provider], now: () => NOW, registry: codexRegistry(() => {
    markStarted();
    return response;
  }) });
  activator.reseedAnchor(provider.id, { resetMs: NOW - 5_000 });
  assert.equal(activator.hasInFlightClaim(provider.id), false);
  const pending = activator.tick();
  await Promise.race([started, pending]);
  try {
    assert.equal(activator.hasInFlightClaim(provider.id), true);
  } finally {
    finish({ id: 'resp_1' });
    await pending;
  }
  assert.equal(activator.hasInFlightClaim(provider.id), false);
});

test('codex activate: chatCompletions success (registry entry unwraps .runtime)', async () => {
  let seen = null;
  const chatCompletions = async (body, opts) => {
    seen = { body, opts };
    return { id: 'resp_1' };
  };
  const out = await codex.activate({
    provider: CODEX_PROVIDER, model: 'gpt-5.2', prompt: 'ping', maxTokens: 16,
    timeoutMs: 5000, registry: codexRegistry(chatCompletions),
  });
  assert.equal(out.ok, true);
  assert.equal(out.status, 200);
  assert.ok(Number.isFinite(out.durationMs));
  assert.deepEqual(seen.body, {
    model: 'gpt-5.2',
    messages: [{ role: 'user', content: 'ping' }],
    max_tokens: 16,
    stream: false,
  });
  assert.ok(seen.opts.signal instanceof AbortSignal);
});

test('codex activate: bare registry entry (no .runtime wrapper) also works', async () => {
  const out = await codex.activate({
    provider: CODEX_PROVIDER, model: 'gpt-5.2', prompt: 'p', maxTokens: 8,
    timeoutMs: 5000, registry: codexRegistry(async () => ({}), { wrap: false }),
  });
  assert.equal(out.ok, true);
});

test('codex activate: registry miss / credentials not loaded', async () => {
  const out = await codex.activate({
    provider: CODEX_PROVIDER, model: 'gpt-5.2', prompt: 'p', maxTokens: 8,
    timeoutMs: 5000, registry: { get: () => undefined },
  });
  assert.deepEqual(out, { ok: false, error: 'codex provider not available (registry miss or credentials not loaded)' });
  const noFn = await codex.activate({
    provider: CODEX_PROVIDER, model: 'gpt-5.2', prompt: 'p', maxTokens: 8,
    timeoutMs: 5000, registry: { get: () => ({ runtime: {} }) },
  });
  assert.equal(noFn.ok, false);
  assert.match(noFn.error, /codex provider not available/);
});

test('codex activate: error carries upstream status and truncated message', async () => {
  const chatCompletions = async () => {
    const e = new Error('you are over your usage limit');
    e.status = 429;
    throw e;
  };
  const out = await codex.activate({
    provider: CODEX_PROVIDER, model: 'gpt-5.2', prompt: 'p', maxTokens: 8,
    timeoutMs: 5000, registry: codexRegistry(chatCompletions),
  });
  assert.equal(out.ok, false);
  assert.equal(out.status, 429);
  assert.match(out.error, /Error: you are over your usage limit/);
});

test('codex activate: timeout aborts into error "timeout" with null status', async () => {
  const chatCompletions = (body, opts) => new Promise((_, reject) => {
    opts.signal.addEventListener('abort', () => {
      const e = new Error('This operation was aborted');
      e.name = 'AbortError';
      reject(e);
    });
  });
  const out = await codex.activate({
    provider: CODEX_PROVIDER, model: 'gpt-5.2', prompt: 'p', maxTokens: 8,
    timeoutMs: 25, registry: codexRegistry(chatCompletions),
  });
  assert.equal(out.ok, false);
  assert.equal(out.error, 'timeout');
  assert.equal(out.status, null);
});

test('codex isQuotaCapFailure: usage limit only', () => {
  assert.equal(codex.isQuotaCapFailure(null), false);
  assert.equal(codex.isQuotaCapFailure({ ok: true }), false);
  assert.equal(codex.isQuotaCapFailure({ ok: false, error: 'rate limited' }), false);
  assert.equal(codex.isQuotaCapFailure({ ok: false, error: 'You are over your Usage Limit.' }), true);
});

test('codex selectModel/validateModel: pricing-catalog channel', () => {
  const provider = { models: ['gpt-5.2', 'gpt-5.2-codex'] };
  const pricing = pricingStub({
    costs: {
      'gpt-5.2': { input: 1.25, output: 10 },
      'gpt-5.2-codex': { input: 0.25, output: 2 },
    },
  });
  assert.deepEqual(codex.selectModel({ provider, pricing }), { model: 'gpt-5.2-codex', reason: 'cheapest_priced' });
  assert.deepEqual(codex.validateModel({ provider, model: 'gpt-5.2-codex', pricing }), { valid: true });
  assert.equal(codex.validateModel({ provider, model: 'gpt-4o' }).valid, true); // pricing absent → only local checks
  const nonText = { models: ['gpt-5.2'], modelDefs: { 'gpt-5.2': ['embedding'] } };
  assert.deepEqual(codex.validateModel({ provider: nonText, model: 'gpt-5.2', pricing: null }),
    { valid: false, reason: 'non-text model' });
});

// ── Claude (delegated, token sentinel) ──────────────────────────────────────

const CLAUDE_PROVIDER = {
  id: 'claude-1',
  credentialFile: '/credentials/claude/.credentials.json',
  models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
};

test('claude metadata: host-cli runner, cl prefix, 180s timeout, no grace, maxTokens', () => {
  assert.equal(claude.runner, 'host-cli');
  assert.equal(claude.claimPrefix, 'cl');
  assert.equal(claude.defaultCliTimeoutSec, 180);
  assert.equal(claude.claimGraceSec, 0);
  assert.equal(claude.includeMaxTokens, true);
  assert.equal('activate' in claude, false, 'delegated drivers must not export activate');
});

test('claude readFiveHourReset: external → local → stale-external → null', () => {
  const iso = (ms) => new Date(ms).toISOString();
  const base = { provider: CLAUDE_PROVIDER, now: NOW };
  // external future value wins
  const future = { fiveHourObservation: () => ({ resetMs: NOW + 600_000, resetsAt: iso(NOW + 600_000) }) };
  assert.deepEqual(claude.readFiveHourReset({ ...base, quotaProbe: future }),
    { resetMs: NOW + 600_000, resetsAt: iso(NOW + 600_000), src: 'external' });
  // fresh past value within the 90s dedup window (handled 200s ago, reset 10s ago)
  const past = { lastFiveHourReset: () => ({ resetMs: NOW - 10_000, resetsAt: iso(NOW - 10_000) }) };
  assert.deepEqual(claude.readFiveHourReset({ ...base, quotaProbe: past, st: { lastResetHandledMs: NOW - 200_000 } }),
    { resetMs: NOW - 10_000, resetsAt: iso(NOW - 10_000), src: 'external' });
  // local best anchor when the external value is old news
  const local = { bestFiveHourReset: () => ({ resetMs: NOW + 100_000, resetsAt: iso(NOW + 100_000) }) };
  assert.deepEqual(claude.readFiveHourReset({ ...base, quotaProbe: local }),
    { resetMs: NOW + 100_000, resetsAt: iso(NOW + 100_000), src: 'local' });
  // stale external still beats nothing
  const stale = { lastFiveHourReset: () => ({ resetMs: NOW - 3_600_000, resetsAt: iso(NOW - 3_600_000) }) };
  assert.deepEqual(claude.readFiveHourReset({ ...base, quotaProbe: stale }),
    { resetMs: NOW - 3_600_000, resetsAt: iso(NOW - 3_600_000), src: 'external' });
  // default st {} and custom dedup window
  assert.equal(claude.readFiveHourReset({ ...base, quotaProbe: {} }), null);
  // never-handled state (-Infinity) accepts any past external value as fresh
  const neverHandled = { fiveHourObservation: () => ({ resetMs: NOW - 10_000, resetsAt: iso(NOW - 10_000) }) };
  assert.deepEqual(claude.readFiveHourReset({ ...base, quotaProbe: neverHandled, st: {} }),
    { resetMs: NOW - 10_000, resetsAt: iso(NOW - 10_000), src: 'external' });
  const narrow = { fiveHourObservation: () => ({ resetMs: NOW - 10_000, resetsAt: iso(NOW - 10_000) }) };
  assert.deepEqual(claude.readFiveHourReset({
    ...base, quotaProbe: narrow, st: { lastResetHandledMs: NOW - 30_000 }, anchorDedupMs: 10_000,
  }), { resetMs: NOW - 10_000, resetsAt: iso(NOW - 10_000), src: 'external' });
  assert.equal(claude.readFiveHourReset({ ...base, quotaProbe: null }), null);
});

test('claude readQuotaCap and retainLocalAnchor delegate to the quota probe', () => {
  const cap = { tier: 'weekly', usedPercent: 100, resetMs: NOW + 1, resetsAt: 'iso' };
  const probe = {
    subscriptionQuotaCap: (id, t) => (id === 'claude-1' && t === NOW ? cap : null),
  };
  assert.equal(claude.readQuotaCap({ provider: CLAUDE_PROVIDER, quotaProbe: probe, now: NOW }), cap);
  assert.equal(claude.readQuotaCap({ provider: CLAUDE_PROVIDER, quotaProbe: {}, now: NOW }), null);
  assert.equal(claude.readQuotaCap({ provider: CLAUDE_PROVIDER, quotaProbe: null, now: NOW }), null);

  const retained = [];
  const probe2 = { retainActivationAnchor: (id, anchor) => retained.push({ id, anchor }) };
  claude.retainLocalAnchor({ provider: CLAUDE_PROVIDER, quotaProbe: probe2, anchorMs: NOW + 5 });
  assert.deepEqual(retained, [{ id: 'claude-1', anchor: { resetMs: NOW + 5 } }]);
  // missing probe is a no-op, never a throw
  claude.retainLocalAnchor({ provider: CLAUDE_PROVIDER, quotaProbe: null, anchorMs: NOW });
});

test('claude shouldBootstrap is always false', () => {
  assert.equal(claude.shouldBootstrap({ provider: CLAUDE_PROVIDER, st: {}, observedQuota: {}, now: NOW }), false);
  assert.equal(claude.shouldBootstrap(), false);
});

test('claude selectModel: cheapest claude-* text model, cli catalog wins', () => {
  const pricing = pricingStub({
    costs: {
      'claude-opus-5-5': { input: 5, output: 25 },
      'claude-sonnet-5-5': { input: 3, output: 15 },
      'claude-haiku-5-5': { input: 1, output: 5 },
    },
  });
  const provider = { models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'gpt-5.2'] };
  assert.deepEqual(claude.selectModel({ provider, pricing }), { model: 'claude-haiku-5-5', reason: 'cheapest_priced' });
  const cliModels = ['claude-opus-5-5-low', 'claude-sonnet-5-5-low'];
  const cliPricing = pricingStub({
    costs: { 'claude-opus-5-5-low': { input: 5, output: 25 }, 'claude-sonnet-5-5-low': { input: 3, output: 15 } },
  });
  assert.deepEqual(claude.selectModel({ provider, pricing: cliPricing, cliModels }),
    { model: 'claude-sonnet-5-5-low', reason: 'cheapest_priced' });
  // non-claude ids never selected even when free
  const free = pricingStub({ costs: { 'gpt-5.2': { input: 0, output: 0 } } });
  const provider2 = { models: ['gpt-5.2', 'claude-opus-5-5'] };
  assert.deepEqual(claude.selectModel({ provider: provider2, pricing: free }),
    { model: 'claude-opus-5-5', reason: 'first_unpriced_fallback' });
  // fallbackModel as last resort
  const withFallback = { activation: { fallbackModel: 'claude-sonnet-5-5' } };
  assert.deepEqual(claude.selectModel({ provider: withFallback, pricing, cliModels: [] }),
    { model: 'claude-sonnet-5-5', reason: 'fallback_model' });
  // fallback must be a claude-* text model present in the cli catalog
  const badFallback = { activation: { fallbackModel: 'gpt-5.2' } };
  assert.deepEqual(claude.selectModel({ provider: badFallback, pricing, cliModels: [] }),
    { model: null, reason: 'no_eligible_text_model' });
  const notInCli = { activation: { fallbackModel: 'claude-haiku-5-5' } };
  assert.deepEqual(claude.selectModel({ provider: notInCli, pricing, cliModels: ['gpt-5.2-low'] }),
    { model: null, reason: 'no_eligible_text_model' });
  // unpriced eligible cli candidates still rank (unknown after known)
  assert.deepEqual(claude.selectModel({ provider: {}, pricing, cliModels }),
    { model: 'claude-opus-5-5-low', reason: 'first_unpriced_fallback' });
});

test('claude validateModel: text check unconditional, cli catalog membership', () => {
  const pricing = pricingStub({ types: { 'claude-opus-5-5': 'chat' } });
  assert.deepEqual(claude.validateModel({ provider: CLAUDE_PROVIDER, model: 'claude-opus-5-5', pricing }), { valid: true });
  assert.deepEqual(claude.validateModel({ provider: CLAUDE_PROVIDER, model: '' }), { valid: false, reason: 'missing model' });
  assert.deepEqual(claude.validateModel({ provider: CLAUDE_PROVIDER, model: null }), { valid: false, reason: 'missing model' });
  const nonText = { modelDefs: { 'claude-opus-5-5': ['image'] } };
  assert.deepEqual(claude.validateModel({ provider: nonText, model: 'claude-opus-5-5', pricing: null }),
    { valid: false, reason: 'non-text model' });
  const remoteNonText = pricingStub({ types: { 'claude-opus-5-5': 'image' } });
  assert.deepEqual(claude.validateModel({ provider: CLAUDE_PROVIDER, model: 'claude-opus-5-5', pricing: remoteNonText }),
    { valid: false, reason: 'non-text model' });
  const cliModels = ['claude-opus-5-5-low', 'claude-sonnet-5-5-low', 'claude-haiku-5-5', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const out = claude.validateModel({ provider: CLAUDE_PROVIDER, model: 'claude-opus-5-5', cliModels });
  assert.equal(out.valid, false);
  assert.equal(out.reason, 'model not in CLI catalog');
  assert.equal(out.availableSample.length, 8, 'sample is capped at 8');
});

// ── Claude token sentinel ──────────────────────────────────────

const MARGIN_MS = 600_000;

function credsRead(expiresAt, ok = true) {
  return () => (ok ? { ok: true, expiresAt } : { ok: false, error: 'unreadable' });
}

const NO_BACKOFF = () => 0;

function freshTok() {
  return { failures: 0, nextAttemptAt: 0, lastRefreshAtMs: null };
}

test('claude isAuthError: 401/403 probe failures and expired-token copy', () => {
  assert.equal(claude.isAuthError('auth failed (HTTP 401)'), true);
  assert.equal(claude.isAuthError('auth failed (HTTP 403)'), true);
  assert.equal(claude.isAuthError('access token expired at 2026-12-06T00:00:00Z'), true);
  assert.equal(claude.isAuthError('quota probe failed: HTTP 500'), false);
  assert.equal(claude.isAuthError(null), false);
  assert.equal(claude.isAuthError(''), false);
});

test('claude checkTokenDue: backoff gates everything', () => {
  const out = claude.checkTokenDue({
    provider: CLAUDE_PROVIDER, st: {}, tok: { ...freshTok(), nextAttemptAt: NOW + 1000 },
    quotaProbe: null, readCreds: credsRead(NOW - 1), marginMs: MARGIN_MS, now: NOW,
  });
  assert.deepEqual(out, { due: false, reason: 'backoff' });
});

test('claude checkTokenDue: expired and margin triggers', () => {
  const expired = claude.checkTokenDue({
    provider: CLAUDE_PROVIDER, st: {}, tok: freshTok(), quotaProbe: null,
    readCreds: credsRead(NOW - 1), marginMs: MARGIN_MS, now: NOW,
  });
  assert.deepEqual(expired, { due: true, trigger: 'expired', expiresAtMs: NOW - 1 });
  const near = claude.checkTokenDue({
    provider: CLAUDE_PROVIDER, st: {}, tok: freshTok(), quotaProbe: null,
    readCreds: credsRead(NOW + MARGIN_MS - 1), marginMs: MARGIN_MS, now: NOW,
  });
  assert.deepEqual(near, { due: true, trigger: 'margin', expiresAtMs: NOW + MARGIN_MS - 1 });
  const outsideMargin = claude.checkTokenDue({
    provider: CLAUDE_PROVIDER, st: {}, tok: freshTok(), quotaProbe: null,
    readCreds: credsRead(NOW + MARGIN_MS + 1), marginMs: MARGIN_MS, now: NOW,
  });
  assert.deepEqual(outsideMargin, { due: false, reason: 'fresh' });
});

test('claude checkTokenDue: reactive auth_error from probe state or snapshot', () => {
  const readCreds = credsRead(NOW + 3_600_000); // file looks fresh
  const stateful = { state: { get: (id) => (id === 'claude-1' ? { lastError: 'auth failed (HTTP 401)' } : null) } };
  assert.deepEqual(claude.checkTokenDue({
    provider: CLAUDE_PROVIDER, st: {}, tok: freshTok(), quotaProbe: stateful,
    readCreds, marginMs: MARGIN_MS, now: NOW,
  }), { due: true, trigger: 'auth_error', expiresAtMs: NOW + 3_600_000 });
  const snapOnly = { snapshot: () => ({ 'claude-1': { lastError: 'access token expired at 2026-12-06T00:00:00Z' } }) };
  assert.deepEqual(claude.checkTokenDue({
    provider: CLAUDE_PROVIDER, st: {}, tok: freshTok(), quotaProbe: snapOnly,
    readCreds, marginMs: MARGIN_MS, now: NOW,
  }), { due: true, trigger: 'auth_error', expiresAtMs: NOW + 3_600_000 });
  const healthy = { state: { get: () => ({ lastError: 'HTTP 500' }) } };
  assert.deepEqual(claude.checkTokenDue({
    provider: CLAUDE_PROVIDER, st: {}, tok: freshTok(), quotaProbe: healthy,
    readCreds, marginMs: MARGIN_MS, now: NOW,
  }), { due: false, reason: 'fresh' });
});

test('claude checkTokenDue: unreadable / no-expiresAt credentials', () => {
  assert.deepEqual(claude.checkTokenDue({
    provider: CLAUDE_PROVIDER, st: {}, tok: freshTok(), quotaProbe: null,
    readCreds: credsRead(null, false), marginMs: MARGIN_MS, now: NOW,
  }), { due: false, reason: 'credentials unreadable' });
  assert.deepEqual(claude.checkTokenDue({
    provider: CLAUDE_PROVIDER, st: {}, tok: freshTok(), quotaProbe: null,
    readCreds: credsRead(null), marginMs: MARGIN_MS, now: NOW,
  }), { due: false, reason: 'no expiresAt' });
  // margin 0 disables the proactive margin trigger entirely
  assert.deepEqual(claude.checkTokenDue({
    provider: CLAUDE_PROVIDER, st: {}, tok: freshTok(), quotaProbe: null,
    readCreds: credsRead(NOW + 1), marginMs: 0, now: NOW,
  }), { due: false, reason: 'fresh' });
});

test('claude finishTokenRefresh: rotated credentials reset backoff', () => {
  const tok = { ...freshTok(), failures: 3, nextAttemptAt: NOW + 999 };
  const claim = { trigger: 'margin', tokenExpiresAtMs: NOW - 1000 };
  const out = claude.finishTokenRefresh({
    provider: CLAUDE_PROVIDER, claim, outcome: { ok: true, durationMs: 42 }, tok,
    readCreds: credsRead(NOW + 3_600_000), backoffMsFn: (f) => f * 120_000, now: NOW,
  });
  assert.deepEqual(out, {
    eventPayload: {
      providerId: 'claude-1', trigger: 'margin', durationMs: 42, ok: true,
      expiresAt: new Date(NOW + 3_600_000).toISOString(),
    },
    ok: true,
    refreshed: true,
  });
  assert.deepEqual(tok, { failures: 0, nextAttemptAt: 0, lastRefreshAtMs: NOW });
});

test('claude finishTokenRefresh: lazy-refresh noop re-arms at expiry', () => {
  const tok = freshTok();
  const expiry = NOW + 600_000;
  const claim = { trigger: 'margin', tokenExpiresAtMs: expiry };
  const out = claude.finishTokenRefresh({
    provider: CLAUDE_PROVIDER, claim, outcome: { ok: true }, tok,
    readCreds: credsRead(expiry), backoffMsFn: NO_BACKOFF, now: NOW,
  });
  assert.equal(out.ok, true);
  assert.equal(out.refreshed, false);
  assert.equal(out.eventPayload.note, 'cli lazy refresh: token not rotated (not yet expired), re-armed at expiry');
  assert.equal(out.eventPayload.ok, true);
  assert.deepEqual(tok, { failures: 0, nextAttemptAt: expiry, lastRefreshAtMs: null });
  // expired trigger with no usable credential falls back to one backoff slot
  const tok2 = freshTok();
  const out2 = claude.finishTokenRefresh({
    provider: CLAUDE_PROVIDER, claim: { trigger: 'expired', tokenExpiresAtMs: null },
    outcome: { ok: true }, tok: tok2, readCreds: credsRead(null),
    backoffMsFn: (f) => f * 120_000, now: NOW,
  });
  assert.equal(out2.ok, true);
  assert.equal(out2.refreshed, false);
  assert.equal(tok2.nextAttemptAt, NOW + 120_000);
});

test('claude finishTokenRefresh: failure backoff, and auth_error without advance', () => {
  const tok = freshTok();
  const out = claude.finishTokenRefresh({
    provider: CLAUDE_PROVIDER, claim: { trigger: 'margin', tokenExpiresAtMs: NOW },
    outcome: { ok: false, error: 'claude CLI exited with code 1' }, tok,
    readCreds: credsRead(NOW), backoffMsFn: (f) => f * 120_000, now: NOW,
  });
  assert.equal(out.ok, false);
  assert.equal(out.eventPayload.ok, false);
  assert.equal(out.eventPayload.error, 'claude CLI exited with code 1');
  assert.equal(tok.failures, 1);
  assert.equal(tok.nextAttemptAt, NOW + 120_000);
  // rc 0 on an auth_error claim but credentials unchanged → treated as failure
  const tok2 = freshTok();
  const out2 = claude.finishTokenRefresh({
    provider: CLAUDE_PROVIDER, claim: { trigger: 'auth_error', tokenExpiresAtMs: NOW + 600_000 },
    outcome: { ok: true }, tok: tok2, readCreds: credsRead(NOW + 600_000),
    backoffMsFn: (f) => f * 120_000, now: NOW,
  });
  assert.equal(out2.ok, false);
  assert.equal(out2.eventPayload.error, 'cli reported ok but credentials expiresAt did not advance');
  assert.equal(tok2.failures, 1);
  assert.equal(tok2.nextAttemptAt, NOW + 120_000);
});

test('claude tokenSnapshot: state machine over creds + sentinel state', () => {
  const iso = (ms) => new Date(ms).toISOString();
  const fresh = claude.tokenSnapshot({
    provider: CLAUDE_PROVIDER, st: {}, tok: freshTok(), readCreds: credsRead(NOW + 3_600_000),
    marginSec: 600, now: NOW,
  });
  assert.deepEqual(fresh, {
    marginSec: 600, expiresAt: iso(NOW + 3_600_000), state: 'fresh',
    failures: 0, nextAttemptAt: null, lastRefreshAt: null,
  });
  const due = claude.tokenSnapshot({
    provider: CLAUDE_PROVIDER, st: {}, tok: freshTok(), readCreds: credsRead(NOW + 30_000),
    marginSec: 600, now: NOW,
  });
  assert.equal(due.state, 'due');
  const backoff = claude.tokenSnapshot({
    provider: CLAUDE_PROVIDER, st: {}, tok: { ...freshTok(), nextAttemptAt: NOW + 5000 },
    readCreds: credsRead(NOW + 3_600_000), marginSec: 600, now: NOW,
  });
  assert.equal(backoff.state, 'backoff');
  assert.equal(backoff.nextAttemptAt, iso(NOW + 5000));
  const refreshing = claude.tokenSnapshot({
    provider: CLAUDE_PROVIDER, st: { activating: true, claim: { kind: 'token-refresh' } },
    tok: { ...freshTok(), nextAttemptAt: NOW + 5000 }, readCreds: credsRead(NOW + 3_600_000),
    marginSec: 600, now: NOW,
  });
  assert.equal(refreshing.state, 'refreshing');
  const unreadable = claude.tokenSnapshot({
    provider: CLAUDE_PROVIDER, st: {}, tok: freshTok(), readCreds: credsRead(null, false),
    marginSec: 600, now: NOW,
  });
  assert.equal(unreadable.state, 'unreadable');
  assert.equal(unreadable.expiresAt, null);
  const unknown = claude.tokenSnapshot({
    provider: CLAUDE_PROVIDER, st: {}, tok: freshTok(), readCreds: credsRead(null),
    marginSec: 600, now: NOW,
  });
  assert.equal(unknown.state, 'unknown');
  const refreshed = claude.tokenSnapshot({
    provider: CLAUDE_PROVIDER, st: {}, tok: { ...freshTok(), lastRefreshAtMs: NOW - 1000 },
    readCreds: credsRead(NOW + 3_600_000), marginSec: 600, now: NOW,
  });
  assert.equal(refreshed.lastRefreshAt, iso(NOW - 1000));
});

test('claude nextTokenDueAtMs: backoff, expiry-minus-margin, else null', () => {
  assert.equal(claude.nextTokenDueAtMs({
    provider: CLAUDE_PROVIDER, tok: { ...freshTok(), nextAttemptAt: NOW + 5000 },
    readCreds: credsRead(NOW + 3_600_000), marginSec: 600, now: NOW,
  }), NOW + 5000);
  assert.equal(claude.nextTokenDueAtMs({
    provider: CLAUDE_PROVIDER, tok: freshTok(), readCreds: credsRead(NOW + 3_600_000),
    marginSec: 600, now: NOW,
  }), NOW + 3_600_000 - 600_000);
  assert.equal(claude.nextTokenDueAtMs({
    provider: CLAUDE_PROVIDER, tok: freshTok(), readCreds: credsRead(NOW + 100_000),
    marginSec: 600, now: NOW,
  }), null);
  assert.equal(claude.nextTokenDueAtMs({
    provider: CLAUDE_PROVIDER, tok: freshTok(), readCreds: credsRead(null, false),
    marginSec: 600, now: NOW,
  }), null);
  assert.equal(claude.nextTokenDueAtMs({
    provider: CLAUDE_PROVIDER, tok: null, readCreds: credsRead(null), marginSec: 600, now: NOW,
  }), null);
});

// ── Gemini (delegated, no token sentinel) ───────────────────────────────────

const GEMINI_PROVIDER = { id: 'gemini', models: [] };
const AGY_TEXT = readFileSync(join(here, 'fixtures/agy-models.txt'), 'utf8');
const AGY_MODELS = parseAgyModelsOutput(AGY_TEXT);

function observedQuota(snap) {
  return { latest: (id) => (id === 'gemini' ? snap : null) };
}

test('gemini metadata: collector-cli runner, gm prefix, 90s timeout, 330s grace, no maxTokens', () => {
  assert.equal(gemini.runner, 'collector-cli');
  assert.equal(gemini.claimPrefix, 'gm');
  assert.equal(gemini.defaultCliTimeoutSec, 90);
  assert.equal(gemini.claimGraceSec, 330);
  assert.equal(gemini.includeMaxTokens, false);
  assert.equal('activate' in gemini, false, 'delegated drivers must not export activate');
  assert.equal('checkTokenDue' in gemini, false, 'gemini has no token sentinel');
  assert.equal('finishTokenRefresh' in gemini, false, 'gemini has no token sentinel');
});

test('gemini parses the sanitized agy models fixture (spinner stripped, two-column rows)', () => {
  assert.ok(AGY_TEXT.startsWith('\r⠋ Fetching available models...\r'), 'fixture keeps the real spinner prefix');
  assert.equal(AGY_MODELS.length, 17);
  assert.equal(AGY_MODELS[0], 'gemini-4-neon-low');
  for (const id of [
    'gemini-4-neon-xhigh', 'gemini-4-carbon-low', 'gemini-4-carbon-high',
    'gemini-4-hydrogen-low', 'gemini-4-hydrogen-xhigh',
    'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator-hydrogen',
    'claude-opus-5-5-low', 'claude-sonnet-5-5-high',
  ]) {
    assert.ok(AGY_MODELS.includes(id), `fixture must list ${id}`);
  }
  assert.equal(AGY_MODELS.includes('Fetching'), false);
  assert.equal(gemini.parseAgyModelsOutput, parseAgyModelsOutput, 'convenience re-export is the shared parser');
  assert.deepEqual(gemini.normalizeGeminiCliModel('gemini-4-hydrogen-tiered-low'),
    { baseId: 'gemini-4-hydrogen', effort: 'low' });
});

test('gemini selectModel: cheapest base then lowest effort beats everything else', () => {
  const pricing = pricingStub({
    costs: {
      'gemini-4-hydrogen': { input: 0.1, output: 0.2 },
      'gemini-4-carbon': { input: 1, output: 1 },
      'gemini-4-neon': { input: 2, output: 2 },
    },
  });
  assert.deepEqual(gemini.selectModel({ provider: GEMINI_PROVIDER, pricing, cliModels: AGY_MODELS }),
    { model: 'gemini-4-hydrogen-low', reason: 'cheapest_low_effort' });
  // equal price across bases → lexical tie-break
  const tied = pricingStub({
    costs: {
      'gemini-4-hydrogen': { input: 1, output: 1 },
      'gemini-4-carbon': { input: 1, output: 1 },
    },
  });
  assert.deepEqual(gemini.selectModel({ provider: GEMINI_PROVIDER, pricing: tied, cliModels: AGY_MODELS }),
    { model: 'gemini-4-carbon-low', reason: 'cheapest_low_effort' });
  // same base, same price → lowest effort rank wins
  const one = pricingStub({ costs: { 'gemini-4-hydrogen': { input: 1, output: 1 } } });
  assert.deepEqual(gemini.selectModel({
    provider: GEMINI_PROVIDER, pricing: one, cliModels: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low'],
  }), { model: 'gemini-4-hydrogen-low', reason: 'cheapest_low_effort' });
});

test('gemini selectModel: compound -tiered-low suffix prices via its base id', () => {
  const pricing = pricingStub({
    costs: {
      'gemini-4-hydrogen': { input: 0.1, output: 0.2 },
      'gemini-4-neon': { input: 2, output: 2 },
    },
  });
  assert.deepEqual(gemini.selectModel({
    provider: GEMINI_PROVIDER, pricing: pricing,
    cliModels: ['gemini-4-hydrogen-tiered-low', 'gemini-4-neon-high'],
  }), { model: 'gemini-4-hydrogen-tiered-low', reason: 'cheapest_low_effort' });
});

test('gemini selectModel: fallback accepted only when eligible, catalog or no catalog', () => {
  const provider = (fallbackModel) => ({ id: 'gemini', activation: { fallbackModel } });
  // empty catalog: eligible fallback passes, non-gemini / orchestrator never
  assert.deepEqual(gemini.selectModel({ provider: provider('gemini-4-hydrogen-low'), pricing: null, cliModels: [] }),
    { model: 'gemini-4-hydrogen-low', reason: 'cli_catalog_unavailable' });
  assert.deepEqual(gemini.selectModel({ provider: provider('claude-opus-5-5-low'), pricing: null, cliModels: [] }),
    { model: null, reason: 'cli_catalog_unavailable' });
  assert.deepEqual(gemini.selectModel({ provider: provider('gemini-pro-orchestrator-neon'), pricing: null, cliModels: [] }),
    { model: null, reason: 'cli_catalog_unavailable' });
  // unpriced non-empty catalog: same rejections via the eligible-list membership check
  const claudeOnly = pricingStub({ costs: { 'claude-opus-5-5': { input: 1, output: 1 } } });
  assert.deepEqual(gemini.selectModel({ provider: provider('claude-opus-5-5-low'), pricing: claudeOnly, cliModels: AGY_MODELS }),
    { model: null, reason: 'pricing_unavailable' });
  assert.deepEqual(gemini.selectModel({ provider: provider('gemini-pro-orchestrator-neon'), pricing: claudeOnly, cliModels: AGY_MODELS }),
    { model: null, reason: 'pricing_unavailable' });
  assert.deepEqual(gemini.selectModel({ provider: provider('gemini-4-hydrogen-low'), pricing: claudeOnly, cliModels: AGY_MODELS }),
    { model: 'gemini-4-hydrogen-low', reason: 'pricing_unavailable' });
  // loaded pricing may also reject the fallback base id type
  const imageBase = pricingStub({ types: { 'gemini-4-hydrogen': 'image' } });
  assert.deepEqual(gemini.selectModel({ provider: provider('gemini-4-hydrogen-low'), pricing: imageBase, cliModels: [] }),
    { model: null, reason: 'cli_catalog_unavailable' });
});

test('gemini selectModel: loaded pricing must know a fallback without CLI catalog', () => {
  const pricing = pricingStub({ types: { 'gemini-4-hydrogen': 'chat' } });
  const select = (fallbackModel, cliModels = []) => gemini.selectModel({
    provider: { ...GEMINI_PROVIDER, activation: { fallbackModel } }, pricing, cliModels,
  });
  assert.deepEqual(select('gemini-unlisted-low'), { model: null, reason: 'cli_catalog_unavailable' });
  assert.deepEqual(select('gemini-4-hydrogen-low'), { model: 'gemini-4-hydrogen-low', reason: 'cli_catalog_unavailable' });
  assert.deepEqual(select('gemini-unlisted-low', ['gemini-unlisted-low']),
    { model: 'gemini-unlisted-low', reason: 'pricing_unavailable' });
});

test('gemini eligibility: non-text families and local modelDefs are rejected', () => {
  assert.equal(gemini.isEligibleGeminiActivationModel('gemini-4-hydrogen-low', GEMINI_PROVIDER, null), true);
  assert.equal(gemini.isEligibleGeminiActivationModel('gemini-4-image', GEMINI_PROVIDER, null), false);
  assert.equal(gemini.isEligibleGeminiActivationModel('gemini-4-veo-2', GEMINI_PROVIDER, null), false);
  assert.equal(gemini.isEligibleGeminiActivationModel('gemini-4-hydrogen-tts', GEMINI_PROVIDER, null), false);
  assert.equal(gemini.isEligibleGeminiActivationModel('gemini-pro-orchestrator-neon', GEMINI_PROVIDER, null), false);
  assert.equal(gemini.isEligibleGeminiActivationModel('claude-opus-5-5-low', GEMINI_PROVIDER, null), false);
  assert.equal(gemini.isEligibleGeminiActivationModel(123, GEMINI_PROVIDER, null), false);
  // local non-text modelDefs reject even when no regex family matches
  const local = { modelDefs: { 'gemini-4-hydrogen': ['image'] } };
  assert.equal(gemini.isEligibleGeminiActivationModel('gemini-4-hydrogen-low', local, null), false);
  const defsText = { modelDefs: { 'gemini-4-hydrogen': ['text'] } };
  assert.equal(gemini.isEligibleGeminiActivationModel('gemini-4-hydrogen-low', defsText, null), true);
});

test('gemini validateModel: eligibility plus cli catalog membership', () => {
  assert.deepEqual(gemini.validateModel({
    provider: GEMINI_PROVIDER, model: 'gemini-4-hydrogen-low', pricing: null, cliModels: AGY_MODELS,
  }), { valid: true });
  assert.deepEqual(gemini.validateModel({ provider: GEMINI_PROVIDER, model: '' }), { valid: false, reason: 'missing model' });
  assert.deepEqual(gemini.validateModel({ provider: GEMINI_PROVIDER, model: 'claude-opus-5-5-low' }),
    { valid: false, reason: 'model is not an eligible Gemini text model' });
  assert.deepEqual(gemini.validateModel({ provider: GEMINI_PROVIDER, model: 'gemini-4-image' }),
    { valid: false, reason: 'model is not an eligible Gemini text model' });
  const out = gemini.validateModel({
    provider: GEMINI_PROVIDER, model: 'gemini-4-hydrogen-low', pricing: null, cliModels: ['gemini-4-neon-low', 'gemini-4-carbon-low'],
  });
  assert.deepEqual(out, {
    valid: false, reason: 'model not in CLI catalog',
    availableSample: ['gemini-4-neon-low', 'gemini-4-carbon-low'],
  });
});

test('gemini shouldBootstrap: only with no anchor, fresh window-less snapshot, no cap', () => {
  const snap = { stale: false, fiveHour: null, weekly: { usedPercent: 10 } };
  let seenOpts = null;
  const oq = { latest: (id, opts) => { seenOpts = opts; return snap; } };
  assert.equal(gemini.shouldBootstrap({ provider: GEMINI_PROVIDER, st: {}, observedQuota: oq, cap: null, now: NOW }), true);
  assert.deepEqual(seenOpts, { now: NOW });
  assert.equal(gemini.shouldBootstrap({
    provider: GEMINI_PROVIDER, st: {}, observedQuota: observedQuota({ ...snap, stale: true }), cap: null, now: NOW,
  }), false);
  assert.equal(gemini.shouldBootstrap({
    provider: GEMINI_PROVIDER, st: {}, observedQuota: observedQuota({ ...snap, fiveHour: { resetsAt: '2026-12-06T00:00:00Z' } }), cap: null, now: NOW,
  }), false);
  assert.equal(gemini.shouldBootstrap({
    provider: GEMINI_PROVIDER, st: {}, observedQuota: oq, cap: { tier: 'weekly' }, now: NOW,
  }), false);
  assert.equal(gemini.shouldBootstrap({
    provider: GEMINI_PROVIDER, st: { pendingReset: { resetMs: NOW } }, observedQuota: oq, cap: null, now: NOW,
  }), false);
  assert.equal(gemini.shouldBootstrap({
    provider: GEMINI_PROVIDER, st: { queuedReset: { resetMs: NOW } }, observedQuota: oq, cap: null, now: NOW,
  }), false);
  assert.equal(gemini.shouldBootstrap({
    provider: GEMINI_PROVIDER, st: { activating: true }, observedQuota: oq, cap: null, now: NOW,
  }), false);
  assert.equal(gemini.shouldBootstrap({
    provider: GEMINI_PROVIDER, st: {}, observedQuota: null, cap: null, now: NOW,
  }), false);
});

test('gemini readQuotaCap: weekly 100% and 5h-disabled shapes, else null', () => {
  const resetsAt = new Date(NOW + 3_600_000).toISOString();
  const weekly = observedQuota({ weekly: { usedPercent: 100, resetsAt }, fiveHour: null });
  assert.deepEqual(gemini.readQuotaCap({ provider: GEMINI_PROVIDER, observedQuota: weekly, now: NOW }), {
    tier: 'weekly', usedPercent: 100, resetMs: NOW + 3_600_000, resetsAt,
  });
  const disabled = observedQuota({ weekly: { usedPercent: 42 }, fiveHour: { disabled: true } });
  assert.deepEqual(gemini.readQuotaCap({ provider: GEMINI_PROVIDER, observedQuota: disabled, now: NOW }), {
    tier: 'weekly', usedPercent: 42, resetMs: 0, resetsAt: null,
  });
  const healthy = observedQuota({ weekly: { usedPercent: 42 }, fiveHour: { resetsAt } });
  assert.equal(gemini.readQuotaCap({ provider: GEMINI_PROVIDER, observedQuota: healthy, now: NOW }), null);
  assert.equal(gemini.readQuotaCap({ provider: GEMINI_PROVIDER, observedQuota: null, now: NOW }), null);
});

test('gemini readFiveHourReset: snapshot external anchor, else queued local, else null', () => {
  const iso = (ms) => new Date(ms).toISOString();
  const ext = observedQuota({ fiveHour: { resetsAt: iso(NOW + 600_000) } });
  assert.deepEqual(gemini.readFiveHourReset({ provider: GEMINI_PROVIDER, st: {}, observedQuota: ext, now: NOW }),
    { resetMs: NOW + 600_000, resetsAt: iso(NOW + 600_000), src: 'external' });
  // fresh past value inside the dedup window (handled 200s ago, reset 10s ago)
  const past = observedQuota({ fiveHour: { resetsAt: iso(NOW - 10_000) } });
  assert.deepEqual(gemini.readFiveHourReset({
    provider: GEMINI_PROVIDER, st: { lastResetHandledMs: NOW - 200_000 }, observedQuota: past, now: NOW,
  }), { resetMs: NOW - 10_000, resetsAt: iso(NOW - 10_000), src: 'external' });
  // no snapshot anchor → future queued local (defaults src 'local')
  const st = { queuedReset: { resetMs: NOW + 100_000, resetsAt: iso(NOW + 100_000) } };
  assert.deepEqual(gemini.readFiveHourReset({ provider: GEMINI_PROVIDER, st, observedQuota: observedQuota({}), now: NOW }),
    { resetMs: NOW + 100_000, resetsAt: iso(NOW + 100_000), src: 'local' });
  // nothing usable → null (handled-10s-ago external is not fresh, past queued, empty state)
  assert.equal(gemini.readFiveHourReset({
    provider: GEMINI_PROVIDER, st: { lastResetHandledMs: NOW - 5_000 }, observedQuota: past, now: NOW,
  }), null);
  assert.equal(gemini.readFiveHourReset({
    provider: GEMINI_PROVIDER, st: { queuedReset: { resetMs: NOW - 1000, resetsAt: iso(NOW - 1000) } },
    observedQuota: observedQuota({}), now: NOW,
  }), null);
  assert.equal(gemini.readFiveHourReset({ provider: GEMINI_PROVIDER, st: {}, observedQuota: null, now: NOW }), null);
});

test('gemini retainLocalAnchor: arms the queue slot and only ever moves it forward', () => {
  const st = {};
  gemini.retainLocalAnchor({ st, anchorMs: NOW + 5 });
  assert.deepEqual(st.queuedReset, { resetMs: NOW + 5, resetsAt: new Date(NOW + 5).toISOString(), src: 'local' });
  gemini.retainLocalAnchor({ st, anchorMs: NOW + 1 });
  assert.equal(st.queuedReset.resetMs, NOW + 5, 'a smaller anchor never displaces the queued one');
  gemini.retainLocalAnchor({ st, anchorMs: NOW + 9 });
  assert.equal(st.queuedReset.resetMs, NOW + 9);
  assert.equal(st.queuedReset.resetsAt, new Date(NOW + 9).toISOString());
});

test('gemini isQuotaCapFailure: usage limit only', () => {
  assert.equal(gemini.isQuotaCapFailure(null), false);
  assert.equal(gemini.isQuotaCapFailure({ ok: true }), false);
  assert.equal(gemini.isQuotaCapFailure({ ok: false, error: '429 rate limited' }), false);
  assert.equal(gemini.isQuotaCapFailure({ ok: false, error: 'You have hit your usage limit' }), true);
});
