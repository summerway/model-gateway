// driver-quota-conformance.test.js — MG71: three-branch lazy quota loader
// contract over ALL 7 registered drivers (F-05) plus the R1 requirement that
// importing src/providers/index.js evaluates ZERO src/providers/*/quota.js
// modules (verified in a fresh subprocess via module resolution hooks).

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { listManifests, loadQuotaDriver, driverNames } from '../src/providers/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const ACTIVE_PROBE = ['isConfigured', 'resolveQuotaBase', 'probe'];

test('every registered driver is dispatched strictly by its declared quota source', async () => {
  const manifests = listManifests();
  assert.equal(manifests.length, 7);
  assert.deepEqual(driverNames(), ['glm', 'deepseek', 'openai', 'codex', 'claude', 'dashscope', 'gemini']);
  for (const manifest of manifests) {
    const { driver, capabilities } = manifest;
    const source = capabilities.quota === false ? 'none' : capabilities.quota.source;
    const mod = await loadQuotaDriver(driver);
    if (source === 'none') {
      assert.equal(mod, null, `${driver}: source none must resolve null`);
    } else if (source === 'active-probe') {
      assert.ok(mod, `${driver}: active-probe must resolve the real module`);
      for (const name of ACTIVE_PROBE) {
        assert.equal(typeof mod[name], 'function', `${driver} quota module must export ${name}`);
      }
    } else if (source === 'observed-push') {
      assert.ok(mod, `${driver}: observed-push must resolve the real module`);
      assert.equal(typeof mod.normalizeObservedQuota, 'function', `${driver} quota module must export normalizeObservedQuota`);
      assert.equal('probe' in mod, false, `${driver} quota module must NOT export probe`);
    } else {
      assert.fail(`unknown quota source: ${source}`);
    }
  }
});

test("source 'none' (openai): resolves null and no quota.js exists on disk", async () => {
  const openai = listManifests().find((m) => m.driver === 'openai');
  assert.equal(openai.capabilities.quota.source, 'none');
  assert.equal(await loadQuotaDriver('openai'), null);
  assert.equal(existsSync(join(here, '../src/providers/openai/quota.js')), false, 'src/providers/openai/quota.js must not exist');
});

test("source 'active-probe' (glm/deepseek/codex/claude/dashscope): modules load and satisfy validateQuotaModule", async () => {
  for (const driver of ['glm', 'deepseek', 'codex', 'claude', 'dashscope']) {
    const manifest = listManifests().find((m) => m.driver === driver);
    assert.equal(manifest.capabilities.quota.source, 'active-probe', `${driver} must be active-probe`);
    const mod = await loadQuotaDriver(driver);
    assert.ok(mod && typeof mod === 'object');
    for (const name of ACTIVE_PROBE) assert.equal(typeof mod[name], 'function');
    // probe never requires polling side effects to exist — pure module shape check
    assert.equal(mod.probe.length, 1, `${driver}.probe destructures a single opts argument`);
  }
});

test("source 'observed-push' (gemini): normalizeObservedQuota only, probe forbidden", async () => {
  const manifest = listManifests().find((m) => m.driver === 'gemini');
  assert.equal(manifest.capabilities.quota.source, 'observed-push');
  const mod = await loadQuotaDriver('gemini');
  assert.equal(typeof mod.normalizeObservedQuota, 'function');
  assert.equal('probe' in mod, false);
  assert.equal('isConfigured' in mod, false, 'observed-push drivers are never config-gated');
});

test('unknown driver still throws TypeError from the quota loader', async () => {
  await assert.rejects(() => loadQuotaDriver('nope'), { name: 'TypeError', message: /Unknown provider driver: nope/ });
});

// ── Lazy-load isolation (R1 F-05) ──────────────────────────────────────────
// Spawns a fresh node subprocess that registers module resolution hooks,
// imports src/providers/index.js, and reports every module resolved while
// building the static graph. A module can only be evaluated if it is first
// resolved, so zero quota.js resolutions prove zero evaluations — and the
// sanity asserts below confirm the hook actually captured index.js's static
// graph (contract.js, registry.js, all seven manifests).

const HOOKS = `
import { appendFileSync } from 'node:fs';

export async function initialize(data) {
  globalThis.__quotaIsoLogFile = data.logFile;
}

export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  try { appendFileSync(globalThis.__quotaIsoLogFile, resolved.url + '\\n'); } catch { /* best-effort log */ }
  return resolved;
}
`;

const ISOLATE = `
import { register } from 'node:module';
import { readFileSync } from 'node:fs';

const [logFile, entry] = process.argv.slice(2);
register(new URL('./quota-iso-hooks.mjs', import.meta.url), import.meta.url, { data: { logFile } });

const mod = await import(entry);
const resolved = readFileSync(logFile, 'utf8').split('\\n').filter(Boolean);
const quotaModules = resolved.filter((u) => /\\/providers\\/[a-z0-9-]+\\/quota\\.js$/.test(u));
process.stdout.write(JSON.stringify({
  drivers: mod.driverNames().length,
  resolvedCount: resolved.length,
  quotaModules,
  hasIndex: resolved.some((u) => u.endsWith('/providers/index.js')),
  hasContract: resolved.some((u) => u.endsWith('/providers/contract.js')),
  hasRegistry: resolved.some((u) => u.endsWith('/providers/registry.js')),
  manifests: resolved.filter((u) => /\\/providers\\/[a-z0-9-]+\\/manifest\\.js$/.test(u)).length,
}));
`;

test('importing src/providers/index.js resolves and evaluates ZERO quota.js modules (F-05)', { timeout: 30000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'mg71-iso-'));
  try {
    const logFile = join(dir, 'resolved.log');
    writeFileSync(join(dir, 'quota-iso-hooks.mjs'), HOOKS);
    writeFileSync(join(dir, 'quota-iso-isolate.mjs'), ISOLATE);
    const entry = new URL('../src/providers/index.js', import.meta.url).href;
    const run = spawnSync(process.execPath, [join(dir, 'quota-iso-isolate.mjs'), logFile, entry], { encoding: 'utf8', timeout: 25000 });
    assert.equal(run.status, 0, `isolate subprocess failed: ${run.stderr}`);
    const report = JSON.parse(run.stdout);
    assert.equal(report.drivers, 7, 'registry assembled all seven drivers');
    assert.equal(report.hasIndex, true);
    assert.equal(report.hasContract, true);
    assert.equal(report.hasRegistry, true);
    assert.equal(report.manifests, 7, 'all seven manifest modules were resolved (hook captured the static graph)');
    assert.ok(report.resolvedCount > 10, 'static import graph was non-trivially captured');
    assert.deepEqual(report.quotaModules, [], 'no src/providers/*/quota.js module may be resolved (⇒ evaluated) on import');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Config loading isolation (R1 F-05) ─────────────────────────────────────
// Same hooks + a fresh subprocess, but the entry is src/config.js and the
// script additionally calls loadConfig() on a minimal valid config dir: config
// loading (validateConfig → manifest reads) must also evaluate ZERO quota.js
// modules — quota drivers stay behind the registry's lazy loaders.

const CONFIG_ISOLATE = `
import { register } from 'node:module';
import { readFileSync } from 'node:fs';

const [logFile, entry, configDir] = process.argv.slice(2);
register(new URL('./quota-iso-hooks.mjs', import.meta.url), import.meta.url, { data: { logFile } });

const { loadConfig } = await import(entry);
const config = loadConfig(configDir);
const resolved = readFileSync(logFile, 'utf8').split('\\n').filter(Boolean);
const quotaModules = resolved.filter((u) => /\\/providers\\/[a-z0-9-]+\\/quota\\.js$/.test(u));
process.stdout.write(JSON.stringify({
  providers: config.providers.length,
  driver: config.providers[0].driver,
  resolvedCount: resolved.length,
  quotaModules,
  hasConfig: resolved.some((u) => u.endsWith('/src/config.js')),
  hasYaml: resolved.some((u) => u.endsWith('/src/yaml.js')),
  hasProvidersIndex: resolved.some((u) => u.endsWith('/providers/index.js')),
  manifests: resolved.filter((u) => /\\/providers\\/[a-z0-9-]+\\/manifest\\.js$/.test(u)).length,
}));
`;

const MINIMAL_CONFIG = {
  gateway: { keys: ['test-only-key'] },
  providers: [{
    id: 'glm-iso',
    driver: 'glm',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    apiKeyRef: 'env:MG71_ISO_KEY',
    models: ['glm-4.7'],
  }],
};

test('loading + validating a config via src/config.js resolves and evaluates ZERO quota.js modules', { timeout: 30000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'mg71-iso-config-'));
  try {
    const logFile = join(dir, 'resolved.log');
    writeFileSync(join(dir, 'quota-iso-hooks.mjs'), HOOKS);
    writeFileSync(join(dir, 'quota-iso-config.mjs'), CONFIG_ISOLATE);
    const configDir = join(dir, 'config');
    mkdirSync(configDir);
    writeFileSync(join(configDir, 'config.json'), JSON.stringify(MINIMAL_CONFIG));
    const entry = new URL('../src/config.js', import.meta.url).href;
    const run = spawnSync(process.execPath, [join(dir, 'quota-iso-config.mjs'), logFile, entry, configDir], { encoding: 'utf8', timeout: 25000, env: { ...process.env, MG71_ISO_KEY: 'iso-test-key' } });
    assert.equal(run.status, 0, `config isolate subprocess failed: ${run.stderr}`);
    const report = JSON.parse(run.stdout);
    assert.equal(report.providers, 1, 'config loaded the provider entry');
    assert.equal(report.driver, 'glm');
    assert.equal(report.hasConfig, true, 'src/config.js itself was resolved');
    assert.equal(report.hasYaml, true, 'config static graph (yaml.js) was captured by the hook');
    assert.equal(report.hasProvidersIndex, true, 'manifest reads go through providers/index.js');
    assert.equal(report.manifests, 7, 'all seven manifests resolved for config validation');
    assert.ok(report.resolvedCount > 10, 'static import graph was non-trivially captured');
    assert.deepEqual(report.quotaModules, [], 'no src/providers/*/quota.js module may be resolved (⇒ evaluated) while loading config');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
