import { randomBytes } from 'node:crypto';
import { resolveRef } from '../../config.js';
import { validAccountEpoch } from '../../monitor/antigravity-local.js';
import { getManifest, loadActivationDriver } from '../../providers/index.js';
import { sendMail } from '../notify.js';
import { readClaudeCredentials } from '../claude-quota.js';

const DEFAULTS = {
  enabled: true,
  model: null,
  codexModel: null,
  skipWhenExhausted: true,
  delaySec: 60,
  giveUpAfterSec: 900,
  prompt: 'Reply with the two letters OK, repeated 30 times, separated by spaces. No other words.',
  maxTokens: 200,
  timeoutSec: 30,
  backoffStartSec: 120,
  backoffMaxSec: 3600,
};

export const ACTIVATION_ANCHOR_PAD_MS = 15_000;
const FIVE_HOUR_WINDOW_MS = 5 * 3_600_000;
const CLI_MODELS_TTL_MS = 24 * 60 * 60 * 1000;
const CLI_MODELS_STATUSES = new Set(['fresh', 'empty', 'unavailable', 'stale']);
export const GLM_WINDOW_MS = FIVE_HOUR_WINDOW_MS;
export const CODEX_WINDOW_MS = FIVE_HOUR_WINDOW_MS;
export const CLAUDE_WINDOW_MS = FIVE_HOUR_WINDOW_MS;
export const GEMINI_WINDOW_MS = FIVE_HOUR_WINDOW_MS;
export const GEMINI_CLAIM_GRACE_SEC = 330;
export const ANCHOR_DEDUP_MS = 90_000;

const driverFor = provider => provider.driver ?? provider.type;
const capabilitiesFor = provider => getManifest(driverFor(provider))?.capabilities;

export function isActivatableProvider(p) {
  return Boolean(p && p.enabled !== false && capabilitiesFor(p)?.activation);
}

/**
 * Rebuild 5h anchors from persisted activation events (boot recovery —
 * the in-memory retained anchor dies with the process). Newest successful
 * activation per provider whose derived anchor is still in the future wins.
 */
export function restoreAnchorsFromEvents({ providers, quotaProbe, activator, events, now = Date.now } = {}) {
  if (!events?.list) return;
  const t = now();
  for (const p of (providers ?? []).filter(isActivatableProvider)) {
    const { activation, quota } = capabilitiesFor(p);
    const last = events.list({ type: 'activation', limit: 50 }).find((e) => e.providerId === p.id && e.ok);
    if (!last) continue;
    const anchorMs = new Date(last.ts).getTime() + activation.windowMs + ACTIVATION_ANCHOR_PAD_MS;
    if (anchorMs <= t) continue;
    if (activation.mode === 'delegated' && quota?.source === 'observed-push') {
      activator?.reseedAnchor?.(p.id, { resetMs: anchorMs, resetsAt: new Date(anchorMs).toISOString() });
      continue;
    }
    if (quota?.source === 'active-probe') quotaProbe?.retainActivationAnchor?.(p.id, { resetMs: anchorMs });
  }
}

export class WindowActivator {
  constructor({ providers = [], jobs = {}, quotaProbe, events, registry, notifyCfg, observedQuota, pricing = null, windowEvents = null, fetch: fetchFn, readCreds, now } = {}) {
    const cfg = { ...DEFAULTS, ...(jobs?.activate ?? {}) };
    this.cfg = cfg;
    this.providers = providers.filter(isActivatableProvider);
    this.registry = registry ?? null;
    this.quotaProbe = quotaProbe;
    this.observedQuota = observedQuota ?? null;
    this.pricing = pricing;
    this.windowEvents = windowEvents;
    this.drivers = new Map();
    this.cliModels = new Map();
    this.events = events;
    this.notifyCfg = notifyCfg ?? null;
    this.fetchFn = fetchFn ?? globalThis.fetch;
    this.readCreds = readCreds ?? readClaudeCredentials;
    this.now = now ?? Date.now;
    // providerId -> {lastResetHandledMs, pendingReset, queuedReset, failures, nextAttemptAt, activating}
    this.state = new Map();
    this.timer = null;
  }

  start() {
    if (!this.cfg.enabled || this.timer) return this;
    this.#ensureDrivers().catch(() => {});
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, Math.min(this.cfg.delaySec, 15) * 1000); // poll often enough to meet 60s activation window; sends only once
    this.timer.unref?.();
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    return this;
  }

  updateProviders(nextProviders) {
    const previous = new Map(this.providers.map(provider => [provider.id, provider]));
    this.providers = nextProviders.filter(isActivatableProvider);
    for (const provider of this.providers) {
      const old = previous.get(provider.id);
      previous.delete(provider.id);
      const st = this.state.get(provider.id);
      if (st && (JSON.stringify(old?.models) !== JSON.stringify(provider.models)
        || JSON.stringify(old?.modelDefs) !== JSON.stringify(provider.modelDefs)
        || this.#activationModel(old) !== this.#activationModel(provider)
        || old?.activation?.fallbackModel !== provider.activation?.fallbackModel)) {
        st.model = null;
        st.modelInvalid = null;
        st.lastInvalidKey = null;
      }
    }
    for (const id of previous.keys()) {
      this.state.delete(id);
      this.cliModels.delete(id);
    }
  }

  hasInFlightClaim(providerId) {
    return Boolean(this.state.get(providerId)?.activating);
  }

  async #ensureDrivers() {
    const missing = () => [...new Set(this.providers.map(driverFor))].filter(driver => !this.drivers.has(driver));
    for (let pending = missing(); pending.length; pending = missing()) {
      await Promise.all(pending.map(async driver => {
        this.drivers.set(driver, await loadActivationDriver(driver));
      }));
    }
  }

  /** /internal/activator 数据：各 provider 的待激活窗口与重试状态（只读）。 */
  snapshot() {
    const out = {};
    const t = this.now();
    for (const p of this.providers) {
      const actCap = capabilitiesFor(p).activation;
      const cliCatalog = actCap.mode === 'delegated' ? this.getCliCatalog(p.id) : null;
      const catalog = cliCatalog ? { cliCatalog } : {};
      if (this.cfg.enabled === false) {
        out[p.id] = { active: false, reason: 'disabled', ...catalog };
        continue;
      }
      const model = this.#activationModel(p);
      if (!model) {
        out[p.id] = { active: false, reason: `no activation model configured for ${driverFor(p)}`, ...catalog };
        continue;
      }
      const st = this.#state(p.id);
      const mod = this.drivers.get(driverFor(p));
      const cap = this.#capFor(p, mod, t);
      out[p.id] = {
        active: true,
        ...catalog,
        model: st.model ?? model,
        modelInvalid: st.modelInvalid ?? null,
        ...(mod && actCap.mode === 'delegated' ? {
          runner: mod.runner,
          claim: st.claim ? { id: st.claim.id, task: st.claim.kind, expiresAt: st.claim.expiresAtIso } : null,
        } : {}),
        ...(mod && actCap.supportsTokenSentinel ? { tokenRefresh: mod.tokenSnapshot({
          provider: p, st, tok: this.#tokenState(st), readCreds: this.readCreds, marginSec: this.#marginSec(p), now: t,
        }) } : {}),
        suppressed: cap ? { reason: 'quota_exhausted', tier: cap.tier, usedPercent: cap.usedPercent, until: cap.resetsAt } : null,
        pendingReset: st.pendingReset
          ? { resetsAt: st.pendingReset.resetsAt, src: st.pendingReset.src }
          : null,
        queuedReset: st.queuedReset
          ? { resetsAt: st.queuedReset.resetsAt, src: st.queuedReset.src }
          : null,
        attempts: st.attempts ?? 0,
        failures: st.failures ?? 0,
        nextAttemptAt: st.nextAttemptAt > 0 ? new Date(st.nextAttemptAt).toISOString() : null,
        lastResetHandledAt: st.lastResetHandledMs ? new Date(st.lastResetHandledMs).toISOString() : null,
      };
    }
    return out;
  }

  async tick() {
    await this.#ensureDrivers();
    const t = this.now();
    this.#expireClaims(t);
    for (const candidate of this.providers) {
      const provider = this.providers.find(entry => entry.id === candidate.id);
      if (!provider || !this.#activationModel(provider)) continue;
      const mod = this.drivers.get(driverFor(provider));
      const { st, cap } = this.#refreshProvider(provider, mod, t);
      const reset = st.pendingReset;
      if (cap || this.#activationBlock(st, t, mod.claimGraceSec)) continue;
      if (capabilitiesFor(provider).activation.mode !== 'direct') continue;
      st.activating = true;
      try {
        await this.#activate(provider, reset, mod, st);
      } finally {
        st.activating = false;
      }
    }
  }

  #refreshProvider(provider, mod, t) {
    const st = this.#state(provider.id);
    const cap = this.#capFor(provider, mod, t);
    if (cap) {
      if (st.skippedForCapMs !== cap.resetMs) {
        st.skippedForCapMs = cap.resetMs;
        this.events?.record('activation_skipped', {
          providerId: provider.id,
          reason: 'quota_exhausted',
          tier: cap.tier,
          usedPercent: cap.usedPercent,
          resumesAt: cap.resetsAt,
        });
      }
      return { st, cap };
    }
    const observed = mod.readFiveHourReset
      ? mod.readFiveHourReset({ provider, st, quotaProbe: this.quotaProbe, observedQuota: this.observedQuota, now: t, anchorDedupMs: ANCHOR_DEDUP_MS })
      : this.#readProbeReset(provider, st, t);
    const dedupAfter = (st.lastResetHandledMs ?? -Infinity) + ANCHOR_DEDUP_MS;
    const fresh = observed && (observed.src !== 'external' || observed.resetMs > dedupAfter) ? observed : null;
    if (st.queuedReset?.src === 'external' && st.queuedReset.resetMs <= dedupAfter) st.queuedReset = null;
    if (fresh?.src === 'external'
        && st.pendingReset?.src === 'local' && (st.attempts ?? 0) === 0 && t <= st.pendingReset.resetMs && !st.activating) {
      this.#armReset(st, fresh);
    }
    if (fresh && fresh.resetMs > (st.pendingReset?.resetMs ?? -Infinity)
        && fresh.resetMs > (st.queuedReset?.resetMs ?? -Infinity)) {
      st.queuedReset = fresh;
    }
    if (st.pendingReset?.src === 'bootstrap' && !st.activating && st.failures === 0
        && t > st.pendingReset.resetMs + mod.claimGraceSec * 1000) st.pendingReset = null;
    const old = st.pendingReset;
    if (!old || (st.queuedReset && !st.activating
        && (st.lastResetHandledMs === old.resetMs || t > old.resetMs + this.cfg.giveUpAfterSec * 1000))) {
      this.#armReset(st, st.queuedReset);
    }
    if (mod.shouldBootstrap?.({ provider, st, observedQuota: this.observedQuota,
      cap: this.cfg.skipWhenExhausted === false ? this.#capFor(provider, mod, t, true) : null, now: t })) {
      st.pendingReset = { resetMs: t, resetsAt: new Date(t).toISOString(), src: 'bootstrap' };
    }
    const reset = st.pendingReset;
    if (reset && !st.activating && st.failures > 0 && st.lastResetHandledMs !== reset.resetMs
        && this.#activationBlock(st, t, mod.claimGraceSec) === 'window passed') {
      st.lastResetHandledMs = reset.resetMs;
      const activation = capabilitiesFor(provider).activation;
      if (activation.mode === 'delegated') {
        const requeuedMs = reset.resetMs + activation.windowMs + ACTIVATION_ANCHOR_PAD_MS;
        const requeuedAt = new Date(requeuedMs).toISOString();
        if (!st.queuedReset || requeuedMs < st.queuedReset.resetMs) {
          st.queuedReset = { resetMs: requeuedMs, resetsAt: requeuedAt, src: 'local' };
        }
        this.events?.record('activation_gaveup', {
          providerId: provider.id, resetFor: reset.resetsAt, failures: st.failures, attempts: st.attempts, requeuedAt,
        });
      }
    }
    return { st, cap };
  }

  #armReset(st, reset) {
    st.pendingReset = reset;
    st.queuedReset = null;
    st.failures = 0;
    st.nextAttemptAt = 0;
    st.attempts = 0;
    st.notifiedForReset = null;
  }

  #activationBlock(st, t, graceSec = 0) {
    if (st.activating) return 'claim in flight';
    const reset = st.pendingReset;
    if (!reset) return 'no pending reset';
    if (t <= reset.resetMs) return 'not yet reset';
    const inNaturalWindow = t <= reset.resetMs + Math.max(this.cfg.delaySec, graceSec) * 1000;
    const inRetryWindow = st.failures > 0 && t <= reset.resetMs + this.cfg.giveUpAfterSec * 1000;
    if (!inNaturalWindow && !inRetryWindow) return 'window passed';
    if (st.lastResetHandledMs === reset.resetMs) return 'already handled';
    if (st.nextAttemptAt > t) return 'backoff';
    return null;
  }

  #expireClaims(t) {
    for (const p of this.providers) {
      const st = this.state.get(p.id);
      if (!st?.activating || !st.claim) continue;
      if (st.claim.expiresAtMs > t) continue;
      const claim = st.claim;
      st.claim = null;
      st.activating = false;
      if (claim.kind === 'token-refresh') {
        const tok = this.#tokenState(st);
        tok.failures += 1;
        tok.nextAttemptAt = t + this.#tokenBackoffMs(tok.failures);
        this.events?.record('token_refresh', {
          providerId: p.id,
          ok: false,
          trigger: claim.trigger,
          error: `executor claim expired (no result within ${claim.ttlSec}s)`,
        });
        continue;
      }
      this.#finishActivation(p, claim.reset, { ok: false, error: `executor claim expired (no result within ${claim.ttlSec}s)` },
        this.drivers.get(driverFor(p)), claim.model);
    }
  }

  #state(providerId) {
    let st = this.state.get(providerId);
    if (!st) {
      st = { lastResetHandledMs: null, pendingReset: null, queuedReset: null, failures: 0, nextAttemptAt: 0, attempts: 0, activating: false };
      this.state.set(providerId, st);
    }
    return st;
  }

  reseedAnchor(providerId, { resetMs, resetsAt } = {}) {
    const st = this.#state(providerId);
    if (!Number.isFinite(resetMs)) return;
    if (!st.queuedReset || resetMs > st.queuedReset.resetMs) {
      st.queuedReset = { resetMs, resetsAt: resetsAt ?? new Date(resetMs).toISOString(), src: 'local' };
    }
  }

  #capFor(provider, mod, t, force = false) {
    if (!force && this.cfg.skipWhenExhausted === false) return null;
    if (mod?.readQuotaCap) return mod.readQuotaCap({ provider, quotaProbe: this.quotaProbe, observedQuota: this.observedQuota, now: t });
    return this.quotaProbe?.subscriptionQuotaCap?.(provider.id, t) ?? null;
  }

  #tokenState(st) {
    if (!st.token) {
      st.token = { failures: 0, nextAttemptAt: 0, lastRefreshAtMs: null };
    }
    return st.token;
  }

  /** token 哨兵失败退避：与激活同基（120s→3600s 封顶），但不设 give-up ——
   *  token 不轮换 401 空窗就永不自愈，必须一直重试。 */
  #tokenBackoffMs(failures) {
    return Math.min(this.cfg.backoffStartSec * 2 ** Math.max(0, failures - 1), this.cfg.backoffMaxSec) * 1000;
  }

  #marginSec(provider) {
    return provider.activation?.tokenRefreshMarginSec ?? this.cfg[`${driverFor(provider)}TokenRefreshMarginSec`] ?? 900;
  }

  #activationModel(provider) {
    if (!provider) return null;
    if (provider.activation !== undefined) {
      if (provider.activation.enabled === false) return null;
      const raw = typeof provider.activation.model === 'string' ? provider.activation.model.trim() : '';
      return raw || (provider.activation.enabled === true ? 'auto' : null);
    }
    const key = `${driverFor(provider)}Model`;
    return (Object.hasOwn(this.cfg, key) ? this.cfg[key]
      : capabilitiesFor(provider).activation.mode === 'direct' ? this.cfg.model : null) || null;
  }

  getCliCatalog(providerId) {
    const entry = this.cliModels.get(providerId);
    const latestEpoch = this.observedQuota?.latest?.(providerId)?.accountEpoch ?? null;
    if (latestEpoch && entry?.accountEpoch !== latestEpoch) {
      const invalidated = { models: [], status: 'unavailable', accountEpoch: latestEpoch, updatedAt: null };
      this.cliModels.set(providerId, invalidated);
      return invalidated;
    }
    if (entry?.updatedAt != null) {
      // F-20：24h TTL 以真实发现时刻 fetchedAtMs 为基准（无该字段才退 updatedAt）——
      // 采集器反复重发同一份 stale 目录（updatedAt 每次刷新）不能给目录续命。
      const basisMs = Number.isFinite(entry.fetchedAtMs) ? entry.fetchedAtMs : entry.updatedAt;
      if (this.now() - basisMs > CLI_MODELS_TTL_MS) {
        const expired = { ...entry, models: [], status: 'unavailable', updatedAt: null };
        this.cliModels.set(providerId, expired);
        return expired;
      }
    }
    return entry ?? null;
  }

  #chooseModel(provider, mod, raw) {
    const entry = this.getCliCatalog(provider.id);
    const args = { provider, pricing: this.pricing, cliModels: entry?.status === 'unavailable' ? null : entry?.models };
    const selected = raw !== 'auto' ? { model: raw } : mod.selectModel(args);
    const check = selected.model ? mod.validateModel({ ...args, model: selected.model }) : { valid: false, reason: selected.reason };
    return { ...check, model: selected.model ?? null };
  }

  #resolveModel(provider, mod, st) {
    const { valid, model, reason, availableSample } = this.#chooseModel(provider, mod, this.#activationModel(provider));
    if (valid) {
      st.modelInvalid = null;
      st.lastInvalidKey = null;
      st.model = model;
      return model;
    }
    const key = `${provider.id}:${model ?? ''}:${reason}`;
    st.model = null;
    st.modelInvalid = { model, reason };
    if (st.lastInvalidKey !== key) {
      st.lastInvalidKey = key;
      this.events?.record('activation_model_invalid', { providerId: provider.id, model, reason, ...(availableSample ? { availableSample } : {}) });
    }
    return null;
  }

  #readProbeReset(provider, st, t) {
    const known = this.quotaProbe?.fiveHourObservation?.(provider.id) ?? this.quotaProbe?.lastFiveHourReset?.(provider.id);
    if (known && (known.resetMs > t || known.resetMs > (st.lastResetHandledMs ?? -Infinity) + ANCHOR_DEDUP_MS)) {
      return { resetMs: known.resetMs, resetsAt: known.resetsAt, src: 'external' };
    }
    const local = this.quotaProbe?.bestFiveHourReset?.(provider.id);
    if (local && local.resetMs > t) return { resetMs: local.resetMs, resetsAt: local.resetsAt, src: 'local' };
    return known ? { resetMs: known.resetMs, resetsAt: known.resetsAt, src: 'external' } : null;
  }

  async #activate(provider, reset, mod, st) {
    const model = this.#resolveModel(provider, mod, st);
    if (!model) return;
    const outcome = await mod.activate({
      provider, model, prompt: this.cfg.prompt, maxTokens: this.cfg.maxTokens,
      timeoutMs: this.cfg.timeoutSec * 1000, fetch: this.fetchFn, resolveRef, registry: this.registry,
    });
    this.#finishActivation(provider, reset, outcome, mod, model);
  }

  #delegated(providerId, authCtx) {
    const provider = this.providers.find(entry => entry.id === providerId);
    const actCap = provider && capabilitiesFor(provider)?.activation;
    if (actCap?.mode !== 'delegated') return { status: 404, body: { error: 'unknown or non-delegated provider' } };
    if (authCtx?.authRole === 'collector' && actCap.claimAuth !== 'collector') {
      return { status: 403, body: { error: 'forbidden' } };
    }
    return { provider, actCap, mod: this.drivers.get(driverFor(provider)) };
  }

  async claim(providerId, body = {}, authCtx = null) {
    await this.#ensureDrivers();
    const live = this.#delegated(providerId, authCtx);
    if (live.status) return live;
    const { provider, actCap, mod } = live;
    const t = this.now();
    const incomingEpoch = body?.accountEpoch;
    const modelsFetchedAtMs = body?.modelsFetchedAtMs;
    const modelsStatus = body?.modelsStatus;
    if (incomingEpoch !== undefined && !validAccountEpoch(incomingEpoch)) return { status: 400, body: { error: 'invalid accountEpoch' } };
    if (modelsFetchedAtMs !== undefined && (!Number.isFinite(modelsFetchedAtMs) || modelsFetchedAtMs < 0 || modelsFetchedAtMs > t + 300_000)) {
      return { status: 400, body: { error: 'invalid modelsFetchedAtMs' } };
    }
    const latestEpoch = this.observedQuota?.latest?.(providerId)?.accountEpoch ?? null;
    if (modelsStatus !== undefined && !CLI_MODELS_STATUSES.has(modelsStatus)) return { status: 400, body: { error: 'invalid modelsStatus' } };
    // F-16：网关一旦 epoch 绑定就严格执行 —— incomingEpoch 缺失或不匹配一律拒绝，
    // 绝不拿 latestEpoch 回填缺失位，也绝不再给未绑定的旧式采集器分配 claim（旧式
    // 采集器会拿着旧 epoch 在新账号上执行）。纯 legacy 路径只在双方都无 epoch 时走。
    if (latestEpoch !== null && (!incomingEpoch || incomingEpoch !== latestEpoch)) {
      return { due: false, reason: 'stale_account_epoch' };
    }
    const accountEpoch = latestEpoch ?? incomingEpoch ?? null;
    const fetchedAtMs = modelsFetchedAtMs ?? t;
    const previous = this.getCliCatalog(providerId);
    const olderCatalog = previous?.accountEpoch === accountEpoch && Number.isFinite(previous.fetchedAtMs) && fetchedAtMs < previous.fetchedAtMs;
    if (!olderCatalog && (!latestEpoch || latestEpoch === incomingEpoch) && (incomingEpoch !== undefined || !previous?.accountEpoch)) {
      const models = Array.isArray(body?.models)
        ? body.models.filter(model => typeof model === 'string' && model.length > 0 && model.length <= 128)
        : [];
      if (body?.modelsOverflow === true || modelsStatus !== undefined || Array.isArray(body?.models)
        || (incomingEpoch !== undefined && accountEpoch !== previous?.accountEpoch)) {
        const status = body?.modelsOverflow === true ? 'unavailable'
          : modelsStatus ?? (models.length ? 'fresh' : Array.isArray(body?.models) ? 'empty' : 'unavailable');
        this.cliModels.set(providerId, { models: status === 'empty' || status === 'unavailable' ? [] : models,
          status, accountEpoch, fetchedAtMs, updatedAt: t });
      }
    }
    if (this.cfg.enabled === false) return { due: false, reason: 'disabled' };
    this.#expireClaims(t);
    if (!this.#activationModel(provider)) return { due: false, reason: 'activation not configured' };

    const { st, cap } = this.#refreshProvider(provider, mod, t);
    if (cap) return { due: false, reason: 'quota_exhausted', resumesAt: cap.resetsAt, dueAt: cap.resetsAt };
    if (st.activating) return { due: false, reason: 'claim in flight', claimExpiresAt: st.claim?.expiresAtIso ?? null };
    const reason = this.#activationBlock(st, t, mod.claimGraceSec);
    const device = authCtx?.device ?? null;
    let invalid = null;
    if (!reason) {
      const reset = st.pendingReset;
      const model = this.#resolveModel(provider, mod, st);
      if (model) return this.#issueClaim(provider, mod, st, t, { kind: 'activate', model, reset, device, accountEpoch });
      invalid = { model: st.modelInvalid.model, detail: st.modelInvalid.reason };
    }
    if (actCap.supportsTokenSentinel) {
      const token = mod.checkTokenDue({
        provider, st, tok: this.#tokenState(st), quotaProbe: this.quotaProbe,
        readCreds: this.readCreds, marginMs: this.#marginSec(provider) * 1000, now: t,
      });
      if (token.due) {
        const explicit = this.#chooseModel(provider, mod, this.#activationModel(provider));
        const choice = explicit.valid ? explicit : this.#chooseModel(provider, mod, 'auto');
        return this.#issueClaim(provider, mod, st, t, {
          kind: 'token-refresh', model: choice.valid ? choice.model : null, trigger: token.trigger, tokenExpiresAtMs: token.expiresAtMs, device,
        });
      }
    }
    return invalid ? { ...this.#notDueWithNextClaimAt(provider, mod, st, t, 'activation_model_invalid'), ...invalid }
      : this.#notDueWithNextClaimAt(provider, mod, st, t, reason);
  }

  #notDueWithNextClaimAt(provider, mod, st, t, reason) {
    const backoff = st.nextAttemptAt > t ? new Date(st.nextAttemptAt).toISOString() : null;
    if (reason === 'backoff') return { due: false, reason, nextAttemptAt: backoff, dueAt: backoff };
    const dueAtMs = st.nextAttemptAt > t ? st.nextAttemptAt
      : st.pendingReset?.resetMs > t ? st.pendingReset.resetMs
        : mod.nextTokenDueAtMs?.({ provider, tok: st.token, readCreds: this.readCreds, marginSec: this.#marginSec(provider), now: t });
    return { due: false, reason, ...(Number.isFinite(dueAtMs) ? { dueAt: new Date(dueAtMs).toISOString() } : {}) };
  }

  #issueClaim(provider, mod, st, t, details) {
    const timeoutSec = provider.activation?.cliTimeoutSec ?? this.cfg[`${driverFor(provider)}CliTimeoutSec`] ?? mod.defaultCliTimeoutSec;
    const ttlSec = timeoutSec + 30;
    const expiresAtMs = t + ttlSec * 1000;
    const claim = {
      id: `${mod.claimPrefix}-${t.toString(36)}-${randomBytes(8).toString('hex')}`,
      ...details, device: details.device ?? null, ttlSec, expiresAtMs, expiresAtIso: new Date(expiresAtMs).toISOString(),
    };
    st.activating = true;
    st.claim = claim;
    return {
      due: true, task: claim.kind, claimId: claim.id, model: claim.model, prompt: this.cfg.prompt, timeoutSec,
      ...(mod.includeMaxTokens ? { maxTokens: this.cfg.maxTokens } : {}),
      ...(claim.kind === 'activate' ? { resetFor: claim.reset.resetsAt } : {
        trigger: claim.trigger,
        ...(claim.tokenExpiresAtMs != null ? { tokenExpiresAt: new Date(claim.tokenExpiresAtMs).toISOString() } : {}),
      }),
    };
  }

  async report(providerId, claimId, outcome = {}, authCtx = null) {
    await this.#ensureDrivers();
    const live = this.#delegated(providerId, authCtx);
    if (live.status) return live;
    const { provider, mod } = live;
    const t = this.now();
    this.#expireClaims(t);
    const st = this.state.get(providerId);
    const claim = st?.claim;
    if (!claim || claim.id !== claimId) return { ok: false, accepted: false, recorded: false, reason: 'unknown claim' };
    if (claim.device && authCtx?.device && claim.device !== authCtx.device) {
      return { ok: false, accepted: false, recorded: false, reason: 'claim device mismatch' };
    }
    st.claim = null;
    st.activating = false;
    const curEpoch = this.observedQuota?.latest?.(providerId)?.accountEpoch ?? null;
    // F-16：claim 绑定的 epoch 与网关当前不一致、或 claim 未绑定（旧式领取）而网关
    // 此刻已 epoch 绑定 → 拒绝入账，绝不给未知账号锚定窗口。
    if ((claim.accountEpoch && curEpoch && curEpoch !== claim.accountEpoch) ||
        (!claim.accountEpoch && curEpoch !== null)) {
      return { ok: true, accepted: false, reason: 'stale_account_epoch' };
    }
    if (claim.kind === 'token-refresh') {
      const res = mod.finishTokenRefresh({
        provider, claim, outcome, tok: this.#tokenState(st), readCreds: this.readCreds,
        backoffMsFn: failures => this.#tokenBackoffMs(failures), now: t,
      });
      this.events?.record('token_refresh', res.eventPayload);
      return { ok: true, accepted: true, recorded: true, refreshed: res.refreshed ?? false };
    }
    this.#finishActivation(provider, claim.reset, {
      ok: outcome?.ok === true,
      ...(typeof outcome?.status === 'number' ? { status: outcome.status } : {}),
      ...(typeof outcome?.error === 'string' && outcome.error ? { error: outcome.error.slice(0, 300) } : {}),
      ...(typeof outcome?.durationMs === 'number' ? { durationMs: outcome.durationMs } : {}),
    }, mod, claim.model);
    return { ok: true, accepted: true, recorded: true };
  }

  #finishActivation(provider, reset, outcome, mod, model) {
    const st = this.#state(provider.id);
    const t = this.now();
    st.attempts += 1;
    const quotaCap = mod.isQuotaCapFailure(outcome);
    const event = {
      providerId: provider.id,
      model,
      ...(mod.includeMaxTokens === false ? { runner: mod.runner } : { maxTokens: this.cfg.maxTokens }),
      resetFor: reset.resetsAt,
      attempt: st.attempts,
      ...(quotaCap ? { quotaExhausted: true } : {}),
      ...outcome,
    };
    this.events?.record('activation', event);

    if (outcome.ok === true) {
      st.lastResetHandledMs = reset.resetMs;
      st.failures = 0;
      st.nextAttemptAt = 0;
      const anchorMs = t + capabilitiesFor(provider).activation.windowMs + ACTIVATION_ANCHOR_PAD_MS;
      if (mod.retainLocalAnchor) mod.retainLocalAnchor({ provider, st, quotaProbe: this.quotaProbe, anchorMs });
      else this.quotaProbe?.retainActivationAnchor?.(provider.id, { resetMs: anchorMs });
      try {
        this.windowEvents?.recordWindowEvent?.({
          providerId: provider.id, eventType: 'activation', windowKey: '5h', resetAtMs: Math.round(reset.resetMs),
          tsMs: t, ok: true, meta: { model },
        });
      } catch (err) {
        console.error(`[window-activator] recordWindowEvent failed for ${provider.id}: ${err?.message ?? err}`);
      }
      return;
    }

    // 订阅级额度用完（GLM 1310 / ChatGPT usage limit）：重试到额度重置为止都
    // 会失败 → 标记本时刻已处理、不退避、不告警；额度重置后探测恢复，新窗口
    // 观测自然驱动下一次激活。
    if (quotaCap) {
      st.lastResetHandledMs = reset.resetMs;
      st.failures = 0;
      st.nextAttemptAt = 0;
      return;
    }

    // Failure: keep the moment unhandled so backoff-gated retries continue
    // (up to giveUpAfterSec), exponential backoff, single SMTP notify per reset.
    st.failures += 1;
    const backoffMs = Math.min(
      this.cfg.backoffStartSec * 2 ** (st.failures - 1),
      this.cfg.backoffMaxSec,
    ) * 1000;
    st.nextAttemptAt = t + backoffMs;

    if (this.notifyCfg?.smtpUrl && !st.notifiedForReset) {
      st.notifiedForReset = reset.resetMs;
      const url = resolveRef(this.notifyCfg.smtpUrl);
      if (url) {
        sendMail(
          { smtpUrl: url, from: this.notifyCfg.from, to: this.notifyCfg.to },
          {
            subject: `[model-gateway] 5h window activation failed (${driverFor(provider)}:${provider.id})`,
            text: `Activation request failed after 5h window reset ${reset.resetsAt}.\n\nprovider: ${provider.id}\nmodel: ${model}\nerror: ${outcome.error}\nattempt: ${st.attempts}\n\n-- model-gateway window-activator`,
          },
        ).catch(() => {});
      }
    }
  }
}
