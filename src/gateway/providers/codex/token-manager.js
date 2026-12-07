/**
 * TokenManager — codex OAuth 凭据生命周期管理。
 *
 * 职责：
 *  - 启动从 secrets 目录加载只读种子与绑定的私有凭据状态
 *  - getAccessToken()：过期（含提前量）自动刷新；单飞（并发请求只触发一次刷新）
 *  - 刷新成功原子写入私有状态文件（chmod 600），不修改种子；写入 I/O 失败（F-15）
 *    不丢弃已轮换的新凭据 —— 内存保留 + _pendingPersist 待重试，下次访问再落盘
 *  - 连续刷新失败达到阈值 → 标记 unhealthy（fallback 链据此跳过 codex）
 *  - 冷却期：unhealthy 后冷却窗口内不重试刷新，窗口过后允许再试（额度类临时故障可自愈）
 */

import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { refreshAccessToken, OAuthError } from './oauth.js';

export const DEFAULT_EARLY_REFRESH_MS = 5 * 60 * 1000; // 过期前 5min 提前刷新
export const DEFAULT_MAX_REFRESH_FAILURES = 2;
export const DEFAULT_UNHEALTHY_COOLDOWN_MS = 10 * 60 * 1000; // 10min 后允许重试
export const DEFAULT_RELOAD_CHECK_INTERVAL_MS = 60_000;

function fingerprintBytes(bufOrStr) {
  return createHash('sha256').update(bufOrStr).digest('hex');
}

function statSigChanged(prev, st) {
  return !prev || prev.ino !== st.ino || prev.size !== st.size || prev.mtimeMs !== st.mtimeMs;
}

async function realpathIfPresent(filePath) {
  try {
    return await fs.realpath(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  }
}

export class TokenManager {
  #baseStatePath;
  #explicitStateFile;

  constructor({
    secretsDir,
    accountFile = 'codex.json',
    stateFile,
    earlyRefreshMs = DEFAULT_EARLY_REFRESH_MS,
    maxRefreshFailures = DEFAULT_MAX_REFRESH_FAILURES,
    unhealthyCooldownMs = DEFAULT_UNHEALTHY_COOLDOWN_MS,
    reloadCheckIntervalMs = DEFAULT_RELOAD_CHECK_INTERVAL_MS,
    fetchImpl = fetch,
    now = Date.now,
    beforePersist,
  } = {}) {
    if (!secretsDir) throw new TypeError('TokenManager requires secretsDir');
    this.filePath = path.join(secretsDir, accountFile);
    this.#explicitStateFile = stateFile !== undefined;
    const baseStateFile = stateFile ?? 'codex-token-state.json';
    this.#baseStatePath = path.isAbsolute(baseStateFile) ? baseStateFile : path.join(secretsDir, baseStateFile);
    if (path.resolve(this.#baseStatePath) === path.resolve(this.filePath)) {
      throw new TypeError('TokenManager stateFile must not overlap the seed file');
    }
    this.earlyRefreshMs = earlyRefreshMs;
    this.maxRefreshFailures = maxRefreshFailures;
    this.unhealthyCooldownMs = unhealthyCooldownMs;
    this.reloadCheckIntervalMs = reloadCheckIntervalMs;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.beforePersist = beforePersist;
    this.credentials = null;
    this.seedFingerprint = null;
    this.generation = 0;
    this._lastStat = null;
    this._lastContentCheckAt = 0;
    this._syncInflight = null;
    this.unhealthy = false;
    this.unhealthyReason = null;
    this.unhealthySince = null;
    this.refreshFailures = 0;
    this.lastRefreshAttempt = null;
    this.lastError = null;
    this._inflight = null; // 单飞 promise
    this._pendingPersist = null; // F-15：刷新成功但落盘失败时的待重试载荷
    this._persistSeq = 0;
    this._persistQueue = Promise.resolve();
    this._flushInflight = null;
  }

  get statePath() {
    return this.seedFingerprint ? this.#statePathFor(this.seedFingerprint) : this.#baseStatePath;
  }

  #statePathFor(seedFp) {
    const suffix = seedFp.slice(0, 16);
    if (this.#explicitStateFile) {
      const ext = this.#baseStatePath.endsWith('.json') ? '.json' : '';
      const base = ext ? this.#baseStatePath.slice(0, -ext.length) : this.#baseStatePath;
      return `${base}.${suffix}${ext}`;
    }
    const seedBase = path.basename(this.filePath, path.extname(this.filePath));
    return path.join(path.dirname(this.#baseStatePath), `${seedBase}.${suffix}.token-state.json`);
  }

  async #assertStateDoesNotAliasSeed(targetPath) {
    const canonicalEntry = async (filePath) => {
      const dir = path.dirname(filePath);
      return path.join(await realpathIfPresent(dir) ?? path.resolve(dir), path.basename(filePath));
    };
    const seedEntry = await canonicalEntry(this.filePath);
    const seedReal = await realpathIfPresent(this.filePath);
    const targetEntry = await canonicalEntry(targetPath);
    const targetReal = await realpathIfPresent(targetPath);
    if (targetEntry === seedEntry || targetEntry === seedReal ||
        (targetReal !== null && (targetReal === seedEntry || targetReal === seedReal))) {
      throw new TypeError('TokenManager stateFile must not overlap the seed file');
    }
  }

  /** 启动加载；文件不存在返回 false（provider 不可用但不算 fatal）。 */
  async load() {
    return (await this.syncFromDisk({ force: true })).loaded;
  }

  async syncFromDisk({ force = false } = {}) {
    const pending = this._syncInflight;
    if (pending) {
      if (!force || pending.force) return pending.promise;
      await pending.promise;
      return this.syncFromDisk({ force });
    }

    const promise = this.#syncFromDisk(force).finally(() => {
      this._syncInflight = null;
    });
    this._syncInflight = { force, promise };
    return promise;
  }

  async #syncFromDisk(force) {
    let stat = null;
    try {
      stat = await fs.stat(this.filePath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const startGeneration = this.generation;
    let loaded;
    if (!force && !stat && this.seedFingerprint === null) {
      this._lastContentCheckAt = this.now();
      loaded = false;
    } else if (!force && stat && !statSigChanged(this._lastStat, stat) && this.credentials !== null &&
        this.now() - this._lastContentCheckAt < this.reloadCheckIntervalMs) {
      loaded = true;
    } else {
      loaded = await this.#loadFromDisk(stat);
    }
    return { changed: this.generation !== startGeneration, generation: this.generation, loaded };
  }

  async #loadFromDisk(stat) {
    let rawBuf;
    try {
      if (stat) rawBuf = await fs.readFile(this.filePath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    this._lastContentCheckAt = this.now();
    if (!rawBuf) {
      if (this.seedFingerprint !== null) {
        this.generation += 1;
        this._inflight = null;
        this._pendingPersist = null; // 代际变化即弃待重试载荷
        this.refreshFailures = 0;
        this.lastError = null;
      }
      this.credentials = null;
      this.seedFingerprint = null;
      this._lastStat = null;
      this.unhealthy = true;
      this.unhealthyReason = 'credentials file not found';
      this.unhealthySince = null;
      return false;
    }
    const seedFp = fingerprintBytes(rawBuf);
    this._lastStat = { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
    if (seedFp === this.seedFingerprint && this.credentials !== null) return true;

    let seedCreds;
    try {
      seedCreds = normalizeCredentials(JSON.parse(rawBuf.toString('utf8')));
    } catch (err) {
      if (this.credentials !== null) return true;
      throw err;
    }
    let chosen = seedCreds;
    try {
      const state = JSON.parse(await fs.readFile(this.#statePathFor(seedFp), 'utf8'));
      // F-18：同指纹的已提交私有状态是权威轮换结果（种子的 refresh_token 已被
      // OAuth 轮换消耗）——即使 expires 比种子短也采纳，绝不回退到已耗尽的种子。
      if (state?.seedFingerprint === seedFp) {
        chosen = normalizeCredentials(state.credentials);
      }
    } catch (err) {
      if (err.code !== 'ENOENT' && !(err instanceof SyntaxError) && !(err instanceof TypeError)) throw err;
    }
    this.generation += 1;
    this._inflight = null;
    this._pendingPersist = null; // 代际变化即弃待重试载荷
    this.unhealthy = false;
    this.unhealthyReason = null;
    this.unhealthySince = null;
    this.refreshFailures = 0;
    this.lastError = null;
    this.seedFingerprint = seedFp;
    this.credentials = chosen;
    return true;
  }

  isExpired() {
    if (!this.credentials) return true;
    return this.now() >= this.credentials.expires - this.earlyRefreshMs;
  }

  isHealthy() {
    if (this.unhealthy) {
      // 冷却期过后允许探测性恢复（下次 getAccessToken 会重试刷新）
      if (this.unhealthySince !== null && this.now() - this.unhealthySince >= this.unhealthyCooldownMs) {
        return true; // “probation”：仍可尝试，但失败即再度 unhealthy
      }
      return false;
    }
    return this.credentials !== null;
  }

  getStatus() {
    return {
      healthy: this.isHealthy(),
      reason: this.unhealthy ? this.unhealthyReason : null,
      expires: this.credentials?.expires ?? null,
      accountId: this.credentials?.accountId ?? null,
      refreshFailures: this.refreshFailures,
      generation: this.generation,
    };
  }

  /**
   * 取有效 access_token；过期则刷新（单飞）。刷新失败抛 OAuthError 并推进
   * 失败计数 → 达阈值标记 unhealthy（供 fallback 链跳过）。
   */
  async getAccessToken() {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await this.syncFromDisk();
      if (!this._inflight) await this.#flushPendingPersist();
      if (!this.credentials) throw new OAuthError('no credentials loaded');
      if (!this._inflight && !this.isExpired()) return this.credentials.access;
      const startGen = this.generation;
      if (!this._inflight) {
        const pending = this._refresh(startGen, this.seedFingerprint).finally(() => {
          if (this._inflight === pending) this._inflight = null;
        });
        this._inflight = pending;
      }
      try {
        const result = await this._inflight;
        if (!result.staleGeneration && this.generation === startGen) {
          if (result.seedUnverified) throw new OAuthError('could not verify credentials seed');
          return result.access;
        }
      } catch (err) {
        if (this.generation === startGen) throw err;
      }
    }
    throw new OAuthError('credentials changed during refresh');
  }

  async _refresh(gen, seedFp) {
    const nowMs = this.now();
    this.lastRefreshAttempt = nowMs;
    try {
      const fresh = await refreshAccessToken(this.credentials.refresh, {
        fetchImpl: this.fetchImpl,
        now: nowMs,
      });
      if (this.generation !== gen || this.seedFingerprint !== seedFp) return { staleGeneration: true };
      // 刷新响应可能不带 accountId（JWT 缺 claim 时 extractAccountId 返回 null）——继承旧值
      if (!fresh.accountId && this.credentials.accountId) fresh.accountId = this.credentials.accountId;
      const seq = ++this._persistSeq;
      const pending = { credentials: fresh, seedFp, generation: gen, seq };
      this._pendingPersist = pending;
      let persisted;
      try {
        persisted = await this._persist(fresh, seedFp, gen, seq);
      } catch (err) {
        if (this._pendingPersist === pending) this._pendingPersist = null;
        throw err;
      }
      if (persisted.seedMismatch) {
        if (this._pendingPersist === pending) this._pendingPersist = null;
        await this.syncFromDisk({ force: true });
        return { staleGeneration: true };
      }
      if (persisted.superseded || this.generation !== gen || this.seedFingerprint !== seedFp) return { staleGeneration: true };
      // F-15：OAuth 刷新已成功（旧 refresh_token 已被消耗）——即使落盘 I/O 失败也必须
      // 把 fresh 提交进内存，转入待重试；绝不再拿已消耗的旧 token 去刷新。
      this.credentials = fresh;
      this.refreshFailures = 0;
      this.lastError = null;
      this.unhealthy = false;
      this.unhealthyReason = null;
      this.unhealthySince = null;
      if (persisted.persistError) {
        // 警告只带错误码/消息，绝不含凭据
        const detail = persisted.persistError?.code ?? String(persisted.persistError?.message ?? persisted.persistError);
        console.warn(`[codex-token-manager] OAuth 刷新成功但私有状态写入失败（${detail}）：凭据已保留在内存，下次访问时重试落盘`);
      } else if (persisted.ok && this._pendingPersist === pending) {
        this._pendingPersist = null;
      }
      return { access: fresh.access, seedUnverified: persisted.seedUnverified };
    } catch (err) {
      if (this.generation !== gen || this.seedFingerprint !== seedFp) return { staleGeneration: true };
      this.lastError = String(err?.message ?? err);
      this.refreshFailures += 1;
      if (this.refreshFailures >= this.maxRefreshFailures || isPermanentOAuthFailure(err)) {
        this.unhealthy = true;
        this.unhealthyReason = `refresh failed ${this.refreshFailures}x: ${this.lastError}`;
        this.unhealthySince = this.now();
      }
      throw err instanceof OAuthError ? err : new OAuthError(this.lastError);
    }
  }

  /** F-15：上次刷新成功但落盘失败 → 仍在同一（种子指纹, 代）上就重试落盘；成功即清。 */
  async #flushPendingPersist() {
    if (this._flushInflight) return this._flushInflight;
    const pending = this._pendingPersist;
    if (!pending) return;
    if (pending.seedFp !== this.seedFingerprint || pending.generation !== this.generation) {
      this._pendingPersist = null;
      return;
    }
    const flush = this._persist(pending.credentials, pending.seedFp, pending.generation, pending.seq)
      .then(async (persisted) => {
        if (this._pendingPersist !== pending) return;
        if (persisted.seedMismatch) await this.syncFromDisk({ force: true });
        if (persisted.seedUnverified) throw new OAuthError('could not verify credentials seed');
        if (persisted.ok) this._pendingPersist = null;
      }).finally(() => { this._flushInflight = null; });
    this._flushInflight = flush;
    return flush;
  }

  /** 原子写入私有状态（tmp + rename），确保 600 权限。 */
  _persist(nextCreds, expectedSeedFp, expectedGen, expectedSeq) {
    this._persistQueue = this._persistQueue.catch(() => {}).then(() =>
      this.#persistState(nextCreds, expectedSeedFp, expectedGen, expectedSeq));
    return this._persistQueue;
  }

  async #persistState(nextCreds, expectedSeedFp, expectedGen, expectedSeq) {
    await this.beforePersist?.();
    const targetPath = this.#statePathFor(expectedSeedFp);
    const tmp = `${targetPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const state = {
      seedFingerprint: expectedSeedFp,
      credentials: nextCreds,
      updatedAt: new Date(this.now()).toISOString(),
    };
    let seedVerified = false;
    let tmpCreated = false;
    try {
      if (!await this.#seedMatches(expectedSeedFp, expectedGen)) return { ok: false, seedMismatch: true };
      seedVerified = true;
      if (expectedSeq !== this._persistSeq) return { ok: false, superseded: true };
      await this.#assertStateDoesNotAliasSeed(this.#baseStatePath);
      await this.#assertStateDoesNotAliasSeed(targetPath);
      await this.#assertStateDoesNotAliasSeed(tmp);
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      if (expectedSeq !== this._persistSeq) return { ok: false, superseded: true };
      tmpCreated = true;
      await fs.writeFile(tmp, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      await fs.chmod(tmp, 0o600);
      await this.#assertStateDoesNotAliasSeed(targetPath);
      seedVerified = false;
      if (!await this.#seedMatches(expectedSeedFp, expectedGen)) return { ok: false, seedMismatch: true };
      seedVerified = true;
      if (expectedSeq !== this._persistSeq) return { ok: false, superseded: true };
      await fs.rename(tmp, targetPath);
      return { ok: true };
    } catch (err) {
      if (err instanceof TypeError) throw err;
      return { ok: false, persistError: err, ...(!seedVerified ? { seedUnverified: true } : {}) };
    } finally {
      if (tmpCreated) await fs.rm(tmp, { force: true }).catch(() => {});
    }
  }

  async #seedMatches(expectedSeedFp, expectedGen) {
    try {
      const currentSeedFp = fingerprintBytes(await fs.readFile(this.filePath));
      return currentSeedFp === expectedSeedFp && this.generation === expectedGen && this.seedFingerprint === expectedSeedFp;
    } catch (err) {
      if (err.code === 'ENOENT') return false;
      throw err;
    }
  }
}

/** invalid_grant 等永久失败：无需重试，立即 unhealthy。 */
export function isPermanentOAuthFailure(err) {
  return typeof err?.status === 'number' && err.status >= 400 && err.status < 500;
}

/**
 * 凭据形态归一化。接受：
 *  - 网关原生: { type:'oauth', access, refresh, expires, accountId }
 *  - codex CLI auth.json tokens 块: { id_token, access_token, refresh_token, account_id }
 */
export function normalizeCredentials(json) {
  if (!json || typeof json !== 'object') throw new TypeError('invalid credentials file');
  // codex CLI auth.json 顶层形态: { OPENAI_API_KEY, tokens: {...} }
  if (json.tokens && typeof json.tokens === 'object') json = json.tokens;
  // codex CLI tokens 形态
  if (json.access_token && json.refresh_token) {
    return {
      type: 'oauth',
      access: json.access_token,
      refresh: json.refresh_token,
      idToken: json.id_token ?? null,
      expires: typeof json.expires === 'number' ? json.expires : Date.now(), // CLI 形态无 expires：视为已过期，首个请求触发刷新
      accountId: json.account_id ?? null,
    };
  }
  // 网关原生形态
  if (json.access && json.refresh) {
    return {
      type: 'oauth',
      access: json.access,
      refresh: json.refresh,
      idToken: json.idToken ?? null,
      expires: typeof json.expires === 'number' ? json.expires : 0,
      accountId: json.accountId ?? null,
    };
  }
  throw new TypeError(
    'invalid credentials: expected { access, refresh, expires, accountId } or codex tokens { access_token, refresh_token, account_id }',
  );
}
