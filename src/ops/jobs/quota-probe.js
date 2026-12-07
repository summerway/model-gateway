// quota-probe.js — periodic official-quota probe (OLP pattern).
// Per provider with an active quota driver:
//   - probe every intervalSec (default 180s)
//   - success result cached cacheTtlSec (default 180s) — force refresh bypasses cache
//   - failure → exponential backoff (60 → 300s), Retry-After for 429, or 900s for auth
//   - on failure the last successful snapshot stays visible with stale: true
// Exposes snapshot() for GET /internal/quota and nextReset info for the
// window activator. Timerless by default: tick() is idempotent and safe to
// call from a single setInterval loop owned by the caller.

import { resolveRef } from '../../config.js';
import { getManifest, loadQuotaDriver } from '../../providers/index.js';

const DEFAULTS = {
  enabled: true,
  intervalSec: 180,
  cacheTtlSec: 180,
  backoffStartSec: 60,
  backoffMaxSec: 300,
  authBackoffSec: 900,
  timeoutSec: 15,
};
const MAX_RETRY_AFTER_MS = 365 * 24 * 3600 * 1000;
const MAX_DATE_MS = 8.64e15;

function safeIso(ms) {
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS ? new Date(ms).toISOString() : null;
}

function driverOf(provider) {
  return provider.driver ?? provider.type;
}

function credentialGeneration(runtime) {
  if (typeof runtime?.generation === 'number') return runtime.generation;
  return typeof runtime?.tokenManager?.generation === 'number' ? runtime.tokenManager.generation : null;
}

export class QuotaProbe {
  /**
   * @param {object} opts
   * @param {Array} opts.providers - unified catalog providers
   * @param {object} opts.jobs - config.jobs.probe
   * @param {object} opts.events - EventLog
   * @param {object} [opts.registry] - codex provider registry (tokenManager access)
   * @param {Function} [opts.fetch] - injectable fetch (tests)
   * @param {{readFileSync: Function}} [opts.fs] - injectable fs (claude credentials, tests)
   * @param {() => number} [opts.now] - injectable clock (tests)
   */
  constructor({ providers, jobs = {}, events, registry, fetch: fetchFn, fs, now, windowEvents, jitter = Math.random } = {}) {
    this.cfg = { ...DEFAULTS, ...(jobs?.probe ?? jobs ?? {}) };
    this.providers = providers.filter(provider => {
      const driver = driverOf(provider);
      if (provider.enabled === false || getManifest(driver)?.capabilities.quota?.source !== 'active-probe') return false;
      if (driver !== 'dashscope') return true;
      return Boolean(resolveRef(provider.quota?.balanceAccessKeyIdRef ?? provider.balanceAccessKeyIdRef)
        && resolveRef(provider.quota?.balanceAccessKeySecretRef ?? provider.balanceAccessKeySecretRef));
    });
    this.events = events;
    this.windowEvents = windowEvents;
    this.registry = registry ?? null;
    this.fetchFn = fetchFn ?? globalThis.fetch;
    this.fs = fs ?? null;
    this.now = now ?? Date.now;
    this.jitter = jitter;
    // providerId -> state
    this.state = new Map();
    for (const provider of this.providers) {
      this.state.set(provider.id, {
        providerId: provider.id,
        driver: driverOf(provider),
        quotaBase: null,
        snapshot: null, // last successful result (may be stale)
        lastFiveHourReset: null, // retained across GLM snapshots with no nextResetTime
        localAnchor: null, // activation-derived anchor (now+5h); bridges GLM reporting lag/idle windows
        fetchedAt: null, // ms, success time
        expiresAt: null, // ms, cache expiry
        nextAttemptAt: 0, // ms, earliest next probe (backoff gate)
        failures: 0, // consecutive failure count
        lastError: null,
        lastErrorAt: null,
        lastCredentialGeneration: null,
        lastAuthErrorGen: null,
        rateLimitedUntil: null,
        inFlight: null, // promise dedupe
        inFlightGen: null,
      });
    }
    this.timer = null;
  }

  /** Start the periodic loop (no-op when disabled or no glm providers). */
  start() {
    if (!this.cfg.enabled || this.providers.length === 0 || this.timer) return this;
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, Math.min(this.cfg.intervalSec, 60) * 1000);
    this.timer.unref?.();
    // Kick off immediately in the background.
    this.tick().catch(() => {});
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    return this;
  }

  /**
   * Advance the probe cycle, reusing in-flight probes for the current generation.
   */
  async tick({ force = false } = {}) {
    const jobs = [];
    for (const id of this.state.keys()) {
      jobs.push(this.refresh(id, { force }));
    }
    await Promise.allSettled(jobs);
    return this.snapshot();
  }

  #runtime(providerId) {
    try {
      const entry = this.registry?.get?.(providerId);
      return entry?.runtime ?? entry;
    } catch {
      return null;
    }
  }

  async #syncCredentialGeneration(st) {
    const runtime = this.#runtime(st.providerId);
    if (typeof runtime?.syncFromDisk === 'function') {
      await runtime.syncFromDisk().catch(() => {});
    }
    const gen = credentialGeneration(runtime);
    if (gen === null) return false;
    const changed = gen !== st.lastCredentialGeneration;
    st.lastCredentialGeneration = gen;
    if (changed) {
      st.failures = 0;
      st.nextAttemptAt = 0;
      st.expiresAt = null;
      st.snapshot = null;
      st.lastError = null;
      st.lastErrorAt = null;
      st.lastAuthErrorGen = null;
      st.rateLimitedUntil = null;
      st.inFlight = null;
      st.inFlightGen = null;
    }
    return changed;
  }

  /**
   * Probe one provider now. Updates state: success → cache + reset failures;
   * failure → backoff schedule + stale snapshot retained, failure recorded.
   */
  async refresh(providerId, { force = false } = {}) {
    const st = this.state.get(providerId);
    if (!st) throw new Error(`unknown provider ${providerId}`);
    await this.#syncCredentialGeneration(st);
    const startGen = st.lastCredentialGeneration;
    const t0 = this.now();
    // F-19：上游 429 Retry-After 窗口内连 force 也不再打上游（手动连点/面板刷新
    // 不得轰炸限流上游）；凭据代际变更已在上面清掉 rateLimitedUntil，换号后立即恢复探测。
    if (st.rateLimitedUntil && st.rateLimitedUntil > t0) {
      return st.snapshot ?? { stale: true, providerId, rateLimitedUntil: safeIso(st.rateLimitedUntil) };
    }
    if (st.inFlight && st.inFlightGen === startGen) return st.inFlight;

    if (!force && st.snapshot && st.expiresAt > t0) return st.snapshot; // cache hit
    if (!force && st.nextAttemptAt > t0) return st.snapshot ?? { stale: true, providerId };

    const myPromise = (async () => {
      const provider = this.providers.find((p) => p.id === providerId);
      let result;
      try {
        const mod = await loadQuotaDriver(st.driver);
        st.quotaBase ??= mod.resolveQuotaBase(provider);
        if (!mod.isConfigured(provider, { registry: this.registry, resolveRef })) {
          result = { ok: false, error: 'provider quota not configured' };
        } else {
          result = await mod.probe({
            provider, registry: this.registry, resolveRef, fetch: this.fetchFn, fs: this.fs,
            timeoutMs: this.cfg.timeoutSec * 1000, now: this.now,
          });
        }
      } catch (e) {
        result = { ok: false, error: e?.message ?? String(e) };
      }
      const gen = credentialGeneration(this.#runtime(providerId));
      if (st.lastCredentialGeneration !== startGen || (gen !== null && gen !== startGen)) return null;
      if (!result.ok) {
        this.#recordFailure(st, result.error ?? 'probe failed', result);
        return null;
      }
      this.#recordSuccess(st, result);
      return result;
    })().finally(() => {
      if (st.inFlight === myPromise) {
        st.inFlight = null;
        st.inFlightGen = null;
      }
    });
    st.inFlight = myPromise;
    st.inFlightGen = startGen;
    return myPromise;
  }

  #recordSuccess(st, result) {
    const t = this.now();
    const fiveHour = result.tiers?.fiveHour;
    // GLM 在窗口清空后不再上报 nextResetTime；codex/claude 同样可能在激活窗口内
    // 上报无 reset_at 的窗口 —— 保留最近观测，激活器在重置时刻后仍可激活。
    if (Number.isFinite(fiveHour?.resetMs) &&
        fiveHour.resetMs > (st.lastFiveHourReset?.resetMs ?? -Infinity)) {
      st.lastFiveHourReset = { resetMs: fiveHour.resetMs, resetsAt: fiveHour.resetsAt };
    }
    st.snapshot = {
      providerId: st.providerId,
      quotaBase: st.quotaBase,
      ok: true,
      stale: false,
      level: result.level ?? null,
      tiers: result.tiers ?? null,
      balance: result.balance ?? null,
      isAvailable: typeof result.isAvailable === 'boolean' ? result.isAvailable : null,
      fetchedAt: safeIso(t),
      fetchedAtMs: t,
    };
    st.fetchedAt = t;
    st.expiresAt = t + this.cfg.cacheTtlSec * 1000;
    st.nextAttemptAt = t + this.cfg.intervalSec * 1000;
    st.failures = 0;
    st.lastError = null;
    st.lastErrorAt = null;
    st.rateLimitedUntil = null;
    if (this.windowEvents?.observeWindowReset && result.tiers) {
      if (Number.isFinite(fiveHour?.resetMs)) {
        const windowKey = typeof fiveHour.windowSeconds === 'number' && fiveHour.windowSeconds >= 86400 * 20 ? '30d' : '5h';
        this.windowEvents.observeWindowReset({ providerId: st.providerId, windowKey, resetAtMs: fiveHour.resetMs, tsMs: t });
      }
      const weekly = result.tiers.weekly;
      if (Number.isFinite(weekly?.resetMs)) {
        this.windowEvents.observeWindowReset({ providerId: st.providerId, windowKey: 'weekly', resetAtMs: weekly.resetMs, tsMs: t });
      }
    }
  }

  #recordFailure(st, message, meta = {}) {
    const t = this.now();
    const isRateLimit = meta.status === 429;
    const isAuth = meta.status === 401 || meta.status === 403 || meta.authFailed === true;
    st.failures += 1;
    st.lastError = message;
    st.lastErrorAt = safeIso(t);
    // Exponential backoff: start * 2^(failures-1), capped.
    const expBackoffMs = Math.min(
      this.cfg.backoffStartSec * 2 ** (st.failures - 1),
      this.cfg.backoffMaxSec,
    ) * 1000;
    if (isRateLimit) {
      const rawRetryMs = Number.isFinite(meta.retryAfterMs) && meta.retryAfterMs > 0 ? meta.retryAfterMs : 0;
      const retryMs = Math.min(rawRetryMs, MAX_RETRY_AFTER_MS);
      const baseMs = Math.max(expBackoffMs, retryMs);
      const jitterMs = Math.round(this.jitter() * Math.min(30_000, Math.max(1000, Math.floor(baseMs * 0.1))));
      st.nextAttemptAt = Math.min(MAX_DATE_MS, t + baseMs + jitterMs);
      st.rateLimitedUntil = st.nextAttemptAt;
    } else {
      st.nextAttemptAt = t + (isAuth ? this.cfg.authBackoffSec * 1000 : expBackoffMs);
      st.rateLimitedUntil = null;
    }
    if (st.snapshot) st.snapshot.stale = true; // keep last good data visible
    if (isAuth) {
      const gen = st.lastCredentialGeneration ?? 'none';
      if (st.lastAuthErrorGen === gen) return;
      st.lastAuthErrorGen = gen;
    }
    this.events?.record('probe_error', {
      providerId: st.providerId,
      error: message,
      failures: st.failures,
      ...(meta.status !== undefined ? { status: meta.status } : {}),
      ...(isRateLimit ? { rateLimitedUntil: safeIso(st.rateLimitedUntil) } : {}),
    });
  }

  /**
   * Full snapshot for /internal/quota: live values + stale markers + errors.
   */
  snapshot() {
    const t = this.now();
    const out = {};
    for (const [id, st] of this.state) {
      const isStale = st.snapshot ? st.snapshot.stale : false;
      out[id] = {
        providerId: id,
        quotaBase: st.quotaBase,
        ...(st.snapshot
          ? {
              ok: true,
              stale: isStale,
              level: st.snapshot.level,
              tiers: this.#displayTiers(st, t),
              balance: st.snapshot.balance,
              isAvailable: st.snapshot.isAvailable,
              fetchedAt: st.snapshot.fetchedAt,
            }
          : { ok: false, stale: false, tiers: null, balance: null }),
        lastError: st.lastError,
        lastErrorAt: st.lastErrorAt,
        nextAttemptAt: st.nextAttemptAt > 0 ? safeIso(st.nextAttemptAt) : null,
        backingOff: st.failures > 0 && st.nextAttemptAt > t,
        ...(st.rateLimitedUntil && st.rateLimitedUntil > t ? { rateLimitedUntil: safeIso(st.rateLimitedUntil) } : {}),
      };
    }
    return out;
  }

  /** Last GLM/codex 5h reset observed, including when the newest snapshot cleared it. */
  lastFiveHourReset(providerId) {
    return this.state.get(providerId)?.lastFiveHourReset ?? null;
  }

  /**
   * RAW external 5h anchor for the window activator: the retained external
   * observation, else the raw snapshot tier. Deliberately ignores the
   * display fill (#displayTiers) and the local activation anchor so the
   * activator's external/local attribution never gets poisoned.
   */
  fiveHourObservation(providerId) {
    const st = this.state.get(providerId);
    if (!st) return null;
    if (st.lastFiveHourReset) return st.lastFiveHourReset;
    const tier = st.snapshot?.tiers?.fiveHour;
    if (Number.isFinite(tier?.resetMs)) return { resetMs: tier.resetMs, resetsAt: tier.resetsAt };
    return null;
  }

  /**
   * Retain/raise the activation-derived anchor (monotonic). A successful
   * window activation means GLM anchored the fresh 5h window at that request,
   * but its monitor API lags ~5-10 min reporting it (and reports nothing
   * while usage stays ~0) — so we track the derived anchor locally. Kept in
   * a SEPARATE slot from lastFiveHourReset so GLM's authoritative value is
   * never blocked by (nor can erase) our estimate; consumers merge via
   * bestFiveHourReset().
   */
  retainActivationAnchor(providerId, { resetMs, resetsAt } = {}) {
    const st = this.state.get(providerId);
    if (!st || !Number.isFinite(resetMs)) return;
    if (resetMs > (st.localAnchor?.resetMs ?? -Infinity)) {
      st.localAnchor = { resetMs, resetsAt: resetsAt ?? new Date(resetMs).toISOString() };
    }
  }

  /** Best future 5h anchor for a GLM provider: larger of external observation vs local estimate. */
  bestFiveHourReset(providerId) {
    const st = this.state.get(providerId);
    if (!st) return null;
    const ext = st.lastFiveHourReset;
    const local = st.localAnchor;
    if (!ext && !local) return null;
    if (!local) return { ...ext, local: false };
    if (!ext || local.resetMs > ext.resetMs) return { ...local, local: true };
    return { ...ext, local: false };
  }

  /**
   * 订阅级额度（周/月上限）是否已用满。用满 → 返回
   * { resetMs, resetsAt, usedPercent, tier }（重置时刻仍在未来），否则 null。
   * 判据：weekly 档 usedPercent>=100 且未到重置；codex 免费档的
   * primary_window 本身就是 30 天总额度（windowSeconds>=86400），同样视为
   * 订阅上限。5h 档用满不算——那正是窗口激活要解决的问题。stale 快照也采信：
   * resetMs>now 保证「重置已过」必然解除抑制，探测恢复后自然重新评估。
   * 消费方：window-activator（额度用完 → 跳过激活、不告警）。
   */
  subscriptionQuotaCap(providerId, now = this.now()) {
    const st = this.state.get(providerId);
    const tiers = st?.snapshot?.ok ? st.snapshot.tiers : null;
    if (!tiers) return null;
    const weekly = tiers.weekly;
    if (typeof weekly?.usedPercent === 'number' && weekly.usedPercent >= 100 &&
        typeof weekly.resetMs === 'number' && weekly.resetMs > now) {
      return { resetMs: weekly.resetMs, resetsAt: weekly.resetsAt, usedPercent: weekly.usedPercent, tier: 'weekly' };
    }
    const five = tiers.fiveHour;
    if (st.driver === 'codex' && typeof five?.windowSeconds === 'number' && five.windowSeconds >= 86400 &&
        typeof five.usedPercent === 'number' && five.usedPercent >= 100 &&
        typeof five.resetMs === 'number' && five.resetMs > now) {
      return { resetMs: five.resetMs, resetsAt: five.resetsAt, usedPercent: five.usedPercent, tier: 'primary' };
    }
    return null;
  }

  /** GLM/codex/claude 记账延迟空窗：tier 无 resetMs 时用最佳锚点补展示（标记 estimatedReset）。 */
  #displayTiers(st, t) {
    const tiers = st.snapshot?.tiers;
    if (!tiers?.fiveHour) return tiers;
    if (Number.isFinite(tiers.fiveHour.resetMs)) return tiers;
    const best = this.bestFiveHourReset(st.providerId);
    if (!best || best.resetMs <= t) return tiers;
    return { ...tiers, fiveHour: { ...tiers.fiveHour, resetMs: best.resetMs, resetsAt: best.resetsAt, estimatedReset: true } };
  }

  /**
   * Next pending 5h-window reset among GLM providers (for the activator).
   * Returns {providerId, resetMs, resetsAt} of the earliest future reset, or null.
   */
  nextFiveHourReset() {
    const t = this.now();
    let best = null;
    for (const [, st] of this.state) {
      const resetMs = st.snapshot?.tiers?.fiveHour?.resetMs;
      if (typeof resetMs === 'number' && resetMs > t) {
        if (!best || resetMs < best.resetMs) {
          best = { providerId: st.providerId, resetMs, resetsAt: new Date(resetMs).toISOString() };
        }
      }
    }
    return best;
  }
}
