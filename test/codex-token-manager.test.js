/** TokenManager 单元测试 — 过期自动刷新、单飞、失败降级 unhealthy、secrets 持久化（真实临时目录）。 */

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TokenManager, normalizeCredentials, isPermanentOAuthFailure } from '../src/gateway/providers/codex/token-manager.js';
import { OAuthError } from '../src/gateway/providers/codex/oauth.js';

function makeCreds({ expires = Date.now() + 3600_000 } = {}) {
  return { type: 'oauth', access: 'access.old', refresh: 'rt.old', idToken: null, expires, accountId: 'acct-1' };
}

function writeCredsFile(dir, creds) {
  return fs.writeFile(path.join(dir, 'codex.json'), JSON.stringify(creds), { mode: 0o600 });
}

function mockFetchOk({ access = 'access.fresh', refresh = 'rt.fresh', expiresIn = 3600 } = {}) {
  return async () => new Response(JSON.stringify({
    access_token: access, refresh_token: refresh, id_token: 'id.new', expires_in: expiresIn,
  }), { status: 200 });
}

function mockFetchStatus(status, body = '{"error":"invalid_grant"}') {
  return async () => new Response(body, { status });
}

async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'mg-codex-test-'));
}

async function assertPersistedState(tm, seedBytes) {
  assert.deepEqual(await fs.readFile(tm.filePath), seedBytes);
  const seedFingerprint = createHash('sha256').update(seedBytes).digest('hex');
  const statePath = tm.statePath;
  assert.equal(path.basename(statePath), `codex.${seedFingerprint.slice(0, 16)}.token-state.json`);
  const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
  assert.equal((await fs.stat(statePath)).mode & 0o777, 0o600);
  assert.equal(state.seedFingerprint, seedFingerprint);
  assert.deepEqual(state.credentials, tm.credentials);
  assert.equal(state.updatedAt, new Date(tm.now()).toISOString());
  assert.equal(Object.hasOwn(tm.getStatus(), 'seedFingerprint'), false);

  const restarted = new TokenManager({ secretsDir: path.dirname(tm.filePath), now: tm.now });
  assert.equal(await restarted.load(), true);
  assert.deepEqual(restarted.credentials, tm.credentials);
}

describe('load + normalizeCredentials', () => {
  test('加载网关原生形态', async () => {
    const dir = await tmpDir();
    await writeCredsFile(dir, makeCreds());
    const tm = new TokenManager({ secretsDir: dir });
    assert.equal(await tm.load(), true);
    assert.equal(tm.credentials.accountId, 'acct-1');
    assert.equal(tm.isHealthy(), true);
  });

  test('加载 codex CLI tokens 形态（access_token/refresh_token/account_id，无 expires → 视为过期）', async () => {
    const dir = await tmpDir();
    await writeCredsFile(dir, {
      OPENAI_API_KEY: null,
      tokens: { id_token: 'id.x', access_token: 'a.cli', refresh_token: 'rt.cli', account_id: 'acct-cli' },
    });
    const tm = new TokenManager({ secretsDir: dir });
    await tm.load();
    assert.equal(tm.credentials.access, 'a.cli');
    assert.equal(tm.credentials.accountId, 'acct-cli');
    assert.equal(tm.isExpired(), true);
  });

  test('文件缺失 → load false + unhealthy', async () => {
    const tm = new TokenManager({ secretsDir: (await tmpDir()) + '/nonexistent' });
    assert.equal(await tm.load(), false);
    assert.equal(tm.isHealthy(), false);
    assert.match(tm.getStatus().reason, /not found/);
  });

  test('非法形态抛 TypeError', () => {
    assert.throws(() => normalizeCredentials({ foo: 1 }), TypeError);
    assert.throws(() => normalizeCredentials(null), TypeError);
  });
});

describe('getAccessToken 刷新路径', () => {
  test('未过期直接返回，不触发网络', async () => {
    const dir = await tmpDir();
    await writeCredsFile(dir, makeCreds());
    const tm = new TokenManager({ secretsDir: dir, fetchImpl: async () => { throw new Error('should not fetch'); } });
    await tm.load();
    assert.equal(await tm.getAccessToken(), 'access.old');
  });

  test('过期 → 刷新 → 新凭据持久化（600 权限，refresh_token 轮换保留）', async () => {
    const dir = await tmpDir();
    let clock = 5_000_000;
    await writeCredsFile(dir, makeCreds({ expires: clock - 1000 })); // 相对假时钟已过期
    const tm = new TokenManager({
      secretsDir: dir,
      fetchImpl: mockFetchOk({ access: 'access.fresh', refresh: 'rt.rotated' }),
      now: () => clock,
    });
    await tm.load();
    const seedBytes = await fs.readFile(tm.filePath);
    const token = await tm.getAccessToken();
    assert.equal(token, 'access.fresh');
    assert.equal(tm.credentials.refresh, 'rt.rotated');
    assert.equal(tm.credentials.expires, clock + 3600_000);
    await assertPersistedState(tm, seedBytes);
  });

  test('并发 getAccessToken 单飞：只发一次刷新请求', async () => {
    const dir = await tmpDir();
    await writeCredsFile(dir, makeCreds({ expires: Date.now() - 1000 }));
    let calls = 0;
    const tm = new TokenManager({
      secretsDir: dir,
      fetchImpl: async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return mockFetchOk()();
      },
    });
    await tm.load();
    const [a, b, c] = await Promise.all([tm.getAccessToken(), tm.getAccessToken(), tm.getAccessToken()]);
    assert.equal(calls, 1);
    assert.equal(a, b); assert.equal(b, c);
  });

  test('刷新成功但 accountId 为 null → 继承旧值', async () => {
    const dir = await tmpDir();
    await writeCredsFile(dir, makeCreds({ expires: Date.now() - 1000 }));
    // 返回的 access_token 是无 claim 的哑 JWT
    const dumbJwt = `${Buffer.from('{}').toString('base64url')}.${Buffer.from('{}').toString('base64url')}.x`;
    const tm = new TokenManager({ secretsDir: dir, fetchImpl: mockFetchOk({ access: dumbJwt }) });
    await tm.load();
    await tm.getAccessToken();
    assert.equal(tm.credentials.accountId, 'acct-1');
  });

  test('提前刷新窗口：过期前 5min 内触发刷新', async () => {
    const dir = await tmpDir();
    const early = 5 * 60 * 1000;
    // 距过期 4min（< 5min 提前量）→ 应刷新
    await writeCredsFile(dir, makeCreds({ expires: Date.now() + early - 60_000 }));
    const tm = new TokenManager({ secretsDir: dir, fetchImpl: mockFetchOk() });
    await tm.load();
    assert.equal(tm.isExpired(), true);
    const token = await tm.getAccessToken();
    assert.equal(token, 'access.fresh');
  });
});

describe('刷新失败降级（unhealthy → fallback 链跳过）', () => {
  test('连续失败达阈值（默认 2）→ unhealthy；冷却期后 probation 可重试', async () => {
    const dir = await tmpDir();
    let clock = 1_000_000;
    await writeCredsFile(dir, makeCreds({ expires: clock - 1000 })); // 相对假时钟已过期
    const tm = new TokenManager({
      secretsDir: dir,
      fetchImpl: mockFetchStatus(503, 'service unavailable'),
      now: () => clock,
      unhealthyCooldownMs: 10 * 60 * 1000,
    });
    await tm.load();
    // 第 1 次失败：计数 1，仍 healthy（给临时网络故障一次机会）
    await assert.rejects(() => tm.getAccessToken());
    assert.equal(tm.refreshFailures, 1);
    assert.equal(tm.unhealthy, false);
    // 第 2 次失败：unhealthy
    await assert.rejects(() => tm.getAccessToken());
    assert.equal(tm.unhealthy, true);
    assert.match(tm.unhealthyReason, /refresh failed 2x/);
    assert.equal(tm.isHealthy(), false); // 冷却期内
    // 冷却期内直接 getAccessToken 仍可被调用（fallback 引擎用 healthy() 跳过）
    // 推进时钟过冷却期 → probation: healthy()=true，但再次失败立即重回 unhealthy
    clock += 11 * 60 * 1000;
    assert.equal(tm.isHealthy(), true);
    await assert.rejects(() => tm.getAccessToken());
    assert.equal(tm.unhealthy, true);
    assert.equal(tm.refreshFailures, 3);
  });

  test('4xx 永久失败（invalid_grant）→ 首次失败立即 unhealthy', async () => {
    const dir = await tmpDir();
    await writeCredsFile(dir, makeCreds({ expires: Date.now() - 1000 }));
    const tm = new TokenManager({ secretsDir: dir, fetchImpl: mockFetchStatus(400) });
    await tm.load();
    await assert.rejects(() => tm.getAccessToken(), OAuthError);
    assert.equal(tm.unhealthy, true);
    assert.equal(isPermanentOAuthFailure(new OAuthError('x', { status: 400 })), true);
    assert.equal(isPermanentOAuthFailure(new OAuthError('x', { status: 503 })), false);
  });

  test('恢复后状态复位 + 持久化', async () => {
    const dir = await tmpDir();
    const clock = 5_000_000;
    await writeCredsFile(dir, makeCreds({ expires: clock - 1000 }));
    let failFirst = true;
    const tm = new TokenManager({
      secretsDir: dir,
      fetchImpl: async () => (failFirst ? (failFirst = false, mockFetchStatus(500)()) : mockFetchOk()()),
      now: () => clock,
    });
    await tm.load();
    const seedBytes = await fs.readFile(tm.filePath);
    await assert.rejects(() => tm.getAccessToken());
    const token = await tm.getAccessToken();
    assert.equal(token, 'access.fresh');
    assert.equal(tm.unhealthy, false);
    assert.equal(tm.getStatus().healthy, true);
    assert.equal(tm.getStatus().refreshFailures, 0);
    assert.equal(tm.credentials.refresh, 'rt.fresh');
    await assertPersistedState(tm, seedBytes);
  });
});

describe('seed replacement and private state recovery', () => {
  async function replaceSeed(tm, credentials) {
    const replacementPath = `${tm.filePath}.replacement`;
    const bytes = Buffer.from(`${JSON.stringify(credentials, null, 2)}\n`);
    await fs.writeFile(replacementPath, bytes, { mode: 0o600 });
    await fs.rename(replacementPath, tm.filePath);
    return bytes;
  }

  function replacementCreds(clock) {
    return {
      ...makeCreds({ expires: clock + 1800_000 }),
      access: 'access.replacement', refresh: 'rt.replacement', accountId: 'acct-2',
    };
  }

  test('rechecks content at 60s even when an in-place overwrite preserves the stat signature', async () => {
    const dir = await tmpDir();
    let clock = 5_000_000;
    const first = { ...makeCreds({ expires: clock + 3600_000 }), access: 'access.AAAA' };
    const second = { ...first, access: 'access.BBBB' };
    const tm = new TokenManager({ secretsDir: dir, now: () => clock });
    await writeCredsFile(dir, first);
    await fs.utimes(tm.filePath, 1_700_000_000, 1_700_000_000);
    assert.equal(await tm.load(), true);
    const generation = tm.getStatus().generation;
    const original = await fs.stat(tm.filePath);

    await writeCredsFile(dir, second);
    await fs.utimes(tm.filePath, original.atime, original.mtime);
    const overwritten = await fs.stat(tm.filePath);
    assert.equal(overwritten.ino, original.ino);
    assert.equal(overwritten.size, original.size);
    assert.equal(overwritten.mtimeMs, original.mtimeMs);

    clock += 59_999;
    assert.deepEqual(await tm.syncFromDisk(), { changed: false, generation, loaded: true });
    assert.equal(tm.credentials.access, 'access.AAAA');
    clock += 1;
    assert.deepEqual(await tm.syncFromDisk(), { changed: true, generation: generation + 1, loaded: true });
    assert.equal(await tm.getAccessToken(), 'access.BBBB');
  });

  test('recovers an absent seed immediately and fences deletion as a new generation', async () => {
    const dir = await tmpDir();
    const tm = new TokenManager({ secretsDir: dir });
    assert.equal(await tm.load(), false);
    assert.equal(tm.isHealthy(), false);
    assert.deepEqual(await tm.syncFromDisk(), { changed: false, generation: 0, loaded: false });

    const replacement = replacementCreds(Date.now());
    await writeCredsFile(dir, replacement);
    assert.deepEqual(await tm.syncFromDisk(), { changed: true, generation: 1, loaded: true });
    assert.equal(tm.isHealthy(), true);
    assert.equal(await tm.getAccessToken(), replacement.access);

    await fs.unlink(tm.filePath);
    assert.deepEqual(await tm.syncFromDisk(), { changed: true, generation: 2, loaded: false });
    assert.equal(tm.isHealthy(), false);
    await writeCredsFile(dir, replacement);
    assert.equal(await tm.getAccessToken(), replacement.access);
    assert.equal(tm.getStatus().generation, 3);
  });

  test('keeps working credentials during partial or invalid seed writes', async () => {
    const dir = await tmpDir();
    const tm = new TokenManager({ secretsDir: dir });
    const seed = makeCreds();
    await writeCredsFile(dir, seed);
    await tm.load();

    for (const invalidSeed of ['{', '{}']) {
      await fs.writeFile(tm.filePath, invalidSeed);
      assert.deepEqual(await tm.syncFromDisk({ force: true }), { changed: false, generation: 1, loaded: true });
      assert.deepEqual(tm.credentials, seed);
    }
    const replacement = replacementCreds(Date.now());
    await replaceSeed(tm, replacement);
    assert.equal(await tm.getAccessToken(), replacement.access);
    assert.equal(tm.getStatus().generation, 2);
  });

  for (const { scenario, respond } of [
    { scenario: 'success', respond: mockFetchOk() },
    { scenario: '401 invalid_grant', respond: mockFetchStatus(401) },
  ]) {
    test(`discards a stale refresh ${scenario} and returns the new account token`, async () => {
      const dir = await tmpDir();
      const clock = 5_000_000;
      await writeCredsFile(dir, makeCreds({ expires: clock - 1000 }));
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const tm = new TokenManager({
        secretsDir: dir,
        now: () => clock,
        fetchImpl: async () => {
          started.resolve('refresh started');
          await release.promise;
          return respond();
        },
      });
      await tm.load();
      const token = tm.getAccessToken();
      assert.equal(await Promise.race([started.promise, token]), 'refresh started');
      const replacement = replacementCreds(clock);
      try {
        await replaceSeed(tm, replacement);
        assert.deepEqual(await tm.syncFromDisk(), { changed: true, generation: 2, loaded: true });
      } finally {
        release.resolve();
      }

      assert.equal(await token, replacement.access);
      assert.deepEqual(tm.credentials, replacement);
      assert.equal(tm.isHealthy(), true);
      assert.equal(tm.unhealthy, false);
      assert.equal(tm.refreshFailures, 0);
      await assert.rejects(fs.stat(tm.statePath), { code: 'ENOENT' });
    });
  }

  test('returns only the new account token when the seed changes at the write barrier without a sync', async () => {
    const dir = await tmpDir();
    const clock = 5_000_000;
    await writeCredsFile(dir, makeCreds({ expires: clock - 1000 }));
    const reachedBarrier = Promise.withResolvers();
    const releaseBarrier = Promise.withResolvers();
    const tm = new TokenManager({
      secretsDir: dir,
      fetchImpl: mockFetchOk(),
      now: () => clock,
      beforePersist: () => {
        reachedBarrier.resolve('before persist');
        return releaseBarrier.promise;
      },
    });
    await tm.load();
    const priorGeneration = tm.generation;
    const oldStatePath = tm.statePath;
    const refreshed = tm.getAccessToken();
    assert.equal(await Promise.race([reachedBarrier.promise, refreshed]), 'before persist');
    const replacement = replacementCreds(clock);
    let replacementBytes;
    try {
      assert.equal(tm.credentials.access, 'access.old');
      replacementBytes = await replaceSeed(tm, replacement);
    } finally {
      releaseBarrier.resolve();
    }
    assert.equal(await refreshed, replacement.access);
    assert.equal(tm.generation, priorGeneration + 1);
    assert.deepEqual(await fs.readFile(tm.filePath), replacementBytes);
    await assert.rejects(fs.stat(oldStatePath), { code: 'ENOENT' });
    await assert.rejects(fs.stat(tm.statePath), { code: 'ENOENT' });
    const restarted = new TokenManager({ secretsDir: dir });
    assert.equal(await restarted.load(), true);
    assert.deepEqual(restarted.credentials, replacement);
  });

  test('a delayed manager cannot overwrite the new seed’s rotated state', async () => {
    const dir = await tmpDir();
    const clock = 5_000_000;
    const stateFile = 'state.json';
    const seedA = makeCreds({ expires: clock - 1000 });
    const seedB = { ...replacementCreds(clock), expires: clock - 1000 };
    await writeCredsFile(dir, seedA);
    const reachedBarrier = Promise.withResolvers();
    const releaseBarrier = Promise.withResolvers();
    const managerA = new TokenManager({
      secretsDir: dir, stateFile, now: () => clock, fetchImpl: mockFetchOk(),
      beforePersist: () => {
        reachedBarrier.resolve('before persist');
        return releaseBarrier.promise;
      },
    });
    await managerA.load();
    const stateA = managerA.statePath;
    const delayed = managerA.getAccessToken();
    assert.equal(await Promise.race([reachedBarrier.promise, delayed]), 'before persist');

    const managerB = new TokenManager({
      secretsDir: dir, stateFile, now: () => clock,
      fetchImpl: mockFetchOk({ access: 'access.b-rotated', refresh: 'rt.b-rotated' }),
    });
    let seedBytes;
    try {
      seedBytes = await replaceSeed(managerA, seedB);
      assert.equal(await managerB.load(), true);
      const shortFp = createHash('sha256').update(seedBytes).digest('hex').slice(0, 16);
      assert.equal(managerB.statePath, path.join(dir, `state.${shortFp}.json`));
      assert.notEqual(managerB.statePath, stateA);
      assert.equal(await managerB.getAccessToken(), 'access.b-rotated');
    } finally {
      releaseBarrier.resolve();
    }
    assert.equal(await delayed, 'access.b-rotated');

    const managerC = new TokenManager({ secretsDir: dir, stateFile, now: () => clock });
    assert.equal(await managerC.load(), true);
    assert.equal(managerC.credentials.refresh, 'rt.b-rotated');
    assert.equal(await managerC.getAccessToken(), 'access.b-rotated');
    assert.deepEqual(await fs.readFile(managerC.filePath), seedBytes);
  });

  test('rejects a stateFile that aliases the seed through a symlinked parent', async () => {
    const dir = await tmpDir();
    const realDir = path.join(dir, 'real');
    const secretsLink = path.join(dir, 'secrets-link');
    await fs.mkdir(realDir);
    await fs.symlink(realDir, secretsLink, 'dir');
    const clock = 5_000_000;
    await writeCredsFile(realDir, makeCreds({ expires: clock - 1000 }));
    const seedPath = path.join(realDir, 'codex.json');
    const seedBytes = await fs.readFile(seedPath);

    await assert.rejects(async () => {
      const tm = new TokenManager({
        secretsDir: secretsLink, stateFile: seedPath, now: () => clock, fetchImpl: mockFetchOk(),
      });
      assert.equal(await tm.load(), true);
      await tm.getAccessToken();
    }, { message: 'TokenManager stateFile must not overlap the seed file' });
    assert.deepEqual(await fs.readFile(seedPath), seedBytes);
    assert.deepEqual(await fs.readdir(realDir), ['codex.json']);
  });

  test('ignores persisted state from a previous seed on restart', async () => {
    const dir = await tmpDir();
    const clock = 5_000_000;
    await writeCredsFile(dir, makeCreds({ expires: clock - 1000 }));
    const tm = new TokenManager({ secretsDir: dir, fetchImpl: mockFetchOk(), now: () => clock });
    await tm.load();
    assert.equal(await tm.getAccessToken(), 'access.fresh');
    const oldState = JSON.parse(await fs.readFile(tm.statePath, 'utf8'));
    const replacement = replacementCreds(clock);
    assert.ok(oldState.credentials.expires > replacement.expires);
    await replaceSeed(tm, replacement);

    const restarted = new TokenManager({ secretsDir: dir });
    assert.equal(await restarted.load(), true);
    assert.deepEqual(restarted.credentials, replacement);
  });

  test('falls back to the seed when private state is malformed or invalid', async () => {
    const dir = await tmpDir();
    const seed = makeCreds();
    await writeCredsFile(dir, seed);
    const tm = new TokenManager({ secretsDir: dir });
    const seedFingerprint = createHash('sha256').update(await fs.readFile(tm.filePath)).digest('hex');
    assert.equal(await tm.load(), true);
    for (const invalidState of ['{broken', JSON.stringify({ seedFingerprint, credentials: {} })]) {
      await fs.writeFile(tm.statePath, invalidState, { mode: 0o600 });
      const restarted = new TokenManager({ secretsDir: dir });
      assert.equal(await restarted.load(), true);
      assert.deepEqual(restarted.credentials, seed);
    }
  });
});

describe('F-15/F-18: 刷新落盘 I/O 失败解耦 / 权威轮换态采纳', () => {
  test('F-15：落盘 I/O 失败（EACCES）→ 令牌留内存、不重刷新（旧 refresh_token 已被消耗）、写恢复后重试落盘', async (t) => {
    if (process.platform !== 'win32' && process.getuid?.() === 0) {
      return t.skip('root 绕过目录权限控制，无法模拟 EACCES');
    }
    const dir = await tmpDir();
    let clock = 5_000_000;
    let refreshCalls = 0;
    await writeCredsFile(dir, makeCreds({ expires: clock - 1000 }));
    // 状态子目录只读：mkdir 幂等成功，writeFile(tmp) → EACCES
    const stateDir = path.join(dir, 'ro');
    await fs.mkdir(stateDir);
    await fs.chmod(stateDir, 0o500);
    const tm = new TokenManager({
      secretsDir: dir, stateFile: 'ro/state.json', now: () => clock,
      fetchImpl: async () => { refreshCalls += 1; return mockFetchOk({ access: 'access.fresh', refresh: 'rt.fresh' })(); },
    });
    try {
      await tm.load();
      // 刷新成功 + 落盘 I/O 失败：OAuth 已消耗旧 refresh_token → 新令牌必须留在内存
      assert.equal(await tm.getAccessToken(), 'access.fresh');
      assert.equal(refreshCalls, 1);
      assert.equal(tm.credentials.refresh, 'rt.fresh');
      assert.equal(tm.unhealthy, false);
      assert.equal(tm.getStatus().refreshFailures, 0);
      assert.ok(tm._pendingPersist, '落盘失败 → 待重试载荷在位');
      await assert.rejects(fs.stat(tm.statePath), { code: 'ENOENT' }, '状态文件尚未写出');
      // 落盘仍失败时再取令牌：不重新刷新（旧 refresh_token 已被消耗，重刷必 invalid_grant）
      assert.equal(await tm.getAccessToken(), 'access.fresh');
      assert.equal(refreshCalls, 1);
      assert.ok(tm._pendingPersist);
      // 写权限恢复 → 下次访问重试落盘成功并清待重试载荷
      await fs.chmod(stateDir, 0o700);
      assert.equal(await tm.getAccessToken(), 'access.fresh');
      assert.equal(refreshCalls, 1, '落盘重试不再走 OAuth');
      assert.equal(tm._pendingPersist, null);
      const seedFp = createHash('sha256').update(await fs.readFile(tm.filePath)).digest('hex');
      const state = JSON.parse(await fs.readFile(tm.statePath, 'utf8'));
      assert.equal(state.seedFingerprint, seedFp);
      assert.equal(state.credentials.refresh, 'rt.fresh');
      assert.equal((await fs.stat(tm.statePath)).mode & 0o777, 0o600);
    } finally {
      await fs.chmod(stateDir, 0o700).catch(() => {});
    }
  });

  test('F-15: state realpath EACCES retains the rotation until traversal is restored', async (t) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('requires POSIX directory permissions');
    const dir = await tmpDir();
    const stateDir = path.join(dir, 'state');
    await fs.mkdir(stateDir, { mode: 0o700 });
    t.after(async () => {
      await fs.chmod(stateDir, 0o700);
      await fs.rm(dir, { recursive: true, force: true });
    });
    const clock = 5_000_000;
    await writeCredsFile(dir, makeCreds({ expires: clock - 1 }));
    let refreshCalls = 0;
    const tm = new TokenManager({ secretsDir: dir, stateFile: 'state/private.json', now: () => clock,
      fetchImpl: async () => {
        refreshCalls += 1;
        await fs.chmod(stateDir, 0o600);
        return mockFetchOk()();
      } });
    assert.equal(await tm.load(), true);
    assert.equal(await tm.getAccessToken(), 'access.fresh');
    await assert.rejects(fs.realpath(tm.statePath), { code: 'EACCES' });
    assert.equal(tm.credentials.refresh, 'rt.fresh');
    assert.equal(tm._pendingPersist.credentials, tm.credentials);
    assert.equal(tm.getStatus().refreshFailures, 0);
    await fs.chmod(stateDir, 0o700);
    assert.equal(await tm.getAccessToken(), 'access.fresh');
    assert.equal(refreshCalls, 1);
    assert.equal(tm._pendingPersist, null);
    assert.deepEqual(JSON.parse(await fs.readFile(tm.statePath, 'utf8')).credentials, tm.credentials);
  });

  test('F-15: an unreadable seed retains the rotation without returning an unverified token', async (t) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('requires POSIX file permissions');
    const dir = await tmpDir();
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const clock = 5_000_000;
    const seedPath = path.join(dir, 'codex.json');
    await writeCredsFile(dir, makeCreds({ expires: clock - 1 }));
    let refreshCalls = 0;
    const tm = new TokenManager({ secretsDir: dir, now: () => clock,
      fetchImpl: async () => {
        refreshCalls += 1;
        await fs.chmod(seedPath, 0o000);
        return mockFetchOk()();
      } });
    assert.equal(await tm.load(), true);
    await assert.rejects(tm.getAccessToken(), /could not verify credentials seed/);
    await assert.rejects(tm.getAccessToken(), /could not verify credentials seed/);
    assert.equal(tm._pendingPersist.credentials.refresh, 'rt.fresh');
    assert.equal(tm.getStatus().refreshFailures, 0);
    await fs.chmod(seedPath, 0o600);
    assert.equal(await tm.getAccessToken(), 'access.fresh');
    assert.equal(refreshCalls, 1);
    assert.equal(tm._pendingPersist, null);
    assert.deepEqual(JSON.parse(await fs.readFile(tm.statePath, 'utf8')).credentials, tm.credentials);
  });

  test('F-22: overlapping callers flush R1 once and stale commits cannot roll back R2', async (t) => {
    const dir = await tmpDir();
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    let clock = 5_000_000;
    await writeCredsFile(dir, makeCreds({ expires: clock - 1 }));
    const seedBytes = await fs.readFile(path.join(dir, 'codex.json'));
    const flushEntered = Promise.withResolvers();
    const flushRelease = Promise.withResolvers();
    const refreshes = [];
    let persistCalls = 0;
    const tm = new TokenManager({ secretsDir: dir, now: () => clock,
      beforePersist: async () => {
        persistCalls += 1;
        if (persistCalls === 2) {
          flushEntered.resolve('R1 flush');
          await flushRelease.promise;
        }
      },
      fetchImpl: async (url, init) => {
        refreshes.push(new URLSearchParams(init.body).get('refresh_token'));
        const rotation = refreshes.length;
        return mockFetchOk({ access: `access.r${rotation}`, refresh: `rt.r${rotation}`, expiresIn: 600 })();
      } });
    assert.equal(await tm.load(), true);
    await fs.mkdir(tm.statePath);
    assert.equal(await tm.getAccessToken(), 'access.r1');
    const pending = tm._pendingPersist;
    assert.equal(pending.credentials.refresh, 'rt.r1');
    await fs.rmdir(tm.statePath);

    clock += 300_000;
    const callers = Promise.all([tm.getAccessToken(), tm.getAccessToken()]);
    try {
      assert.equal(await Promise.race([flushEntered.promise, callers]), 'R1 flush');
      assert.deepEqual(refreshes, ['rt.old']);
    } finally {
      flushRelease.resolve();
    }
    assert.deepEqual(await callers, ['access.r2', 'access.r2']);
    assert.deepEqual(refreshes, ['rt.old', 'rt.r1']);
    assert.equal(persistCalls, 3);
    assert.equal(tm._pendingPersist, null);
    assert.ok(tm._persistSeq > pending.seq);
    assert.equal(tm.credentials.refresh, 'rt.r2');
    await assertPersistedState(tm, seedBytes);

    assert.deepEqual(await tm._persist(pending.credentials, pending.seedFp, pending.generation, pending.seq),
      { ok: false, superseded: true });
    await assertPersistedState(tm, seedBytes);
  });

  test('F-18：刷新轮换出更短 expires 的状态 → 新进程 load 采纳已提交轮换态，不回退到已消耗的种子', async () => {
    const dir = await tmpDir();
    const clock = 5_000_000;
    const seed = makeCreds({ expires: clock + 5 * 60 * 1000 }); // 提前刷新窗口内
    await writeCredsFile(dir, seed);
    const tm = new TokenManager({
      secretsDir: dir, now: () => clock,
      fetchImpl: mockFetchOk({ access: 'access.rotated', refresh: 'rt.rotated', expiresIn: 120 }),
    });
    await tm.load();
    assert.equal(await tm.getAccessToken(), 'access.rotated');
    assert.equal(tm.credentials.expires, clock + 120_000);
    assert.ok(tm.credentials.expires < seed.expires, '轮换态 expires 短于种子');

    const restarted = new TokenManager({ secretsDir: dir, now: () => clock });
    assert.equal(await restarted.load(), true);
    assert.deepEqual(restarted.credentials, tm.credentials, '同指纹已提交状态是权威轮换结果');
    assert.equal(restarted.credentials.refresh, 'rt.rotated', '不回退到已被消耗的种子 refresh_token');
    assert.deepEqual(JSON.parse(await fs.readFile(restarted.filePath, 'utf8')), seed, '种子文件原样未动');
  });
});
