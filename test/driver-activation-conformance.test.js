// driver-activation-conformance.test.js — MG77: activation capability
// conformance over ALL 7 registered drivers (mode dispatch per
// validateActivationModule from MG75) plus the lazy-load isolation invariant
// (importing src/providers/index.js or loading src/config.js evaluates ZERO
// src/providers/*/activation.js modules) and a layering check that the four
// activation drivers import only their shared helpers.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  listManifests,
  loadActivationDriver,
  driverNames,
  validateActivationModule,
} from '../src/providers/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const DIRECT = ['glm', 'codex'];
const DELEGATED = ['claude', 'gemini'];
const NON_ACTIVATION = ['deepseek', 'openai', 'dashscope'];
const SENTINEL = ['isAuthError', 'checkTokenDue', 'finishTokenRefresh', 'tokenSnapshot', 'nextTokenDueAtMs'];
const DELEGATED_FNS = ['isQuotaCapFailure', 'readFiveHourReset', 'readQuotaCap', 'shouldBootstrap', 'retainLocalAnchor', 'selectModel', 'validateModel'];

test('every registered driver is dispatched strictly by its declared activation capability', async () => {
  const manifests = listManifests();
  assert.equal(manifests.length, 7);
  assert.deepEqual(driverNames(), ['glm', 'deepseek', 'openai', 'codex', 'claude', 'dashscope', 'gemini']);
  for (const manifest of manifests) {
    const { driver, capabilities } = manifest;
    const activation = capabilities.activation;
    if (activation === false) {
      assert.ok(NON_ACTIVATION.includes(driver), `${driver} declares activation:false`);
      assert.equal(await loadActivationDriver(driver), null, `${driver}: activation false must resolve null`);
      assert.equal(existsSync(join(here, `../src/providers/${driver}/activation.js`)), false,
        `src/providers/${driver}/activation.js must not exist on disk`);
      continue;
    }
    assert.equal(activation.mode, DIRECT.includes(driver) ? 'direct' : 'delegated', `${driver} mode mismatch`);
    const mod = await loadActivationDriver(driver);
    assert.ok(mod && typeof mod === 'object', `${driver} activation module must resolve`);
    // the loader already validated; re-assert the frozen contract explicitly
    assert.equal(validateActivationModule(manifest, mod), mod, `${driver} satisfies validateActivationModule`);
    for (const name of ['activate', 'isQuotaCapFailure', 'selectModel', 'validateModel']) {
      if (activation.mode === 'direct' || name !== 'activate') {
        assert.equal(typeof mod[name], 'function', `${driver} must export ${name} as a function`);
      }
    }
    if (activation.mode === 'direct') {
      for (const name of ['claimPrefix', 'checkTokenDue', 'finishTokenRefresh']) {
        assert.equal(name in mod, false, `${driver} (direct) must not export ${name}`);
      }
    } else {
      assert.equal('activate' in mod, false, `${driver} (delegated) must not export activate`);
      assert.ok(typeof mod.runner === 'string' && mod.runner.length > 0, `${driver} exports runner`);
      assert.match(mod.claimPrefix, /^[a-z][a-z0-9-]*$/, `${driver} claimPrefix is a lowercase slug`);
      assert.ok(mod.defaultCliTimeoutSec > 0, `${driver} defaultCliTimeoutSec > 0`);
      assert.ok(mod.claimGraceSec >= 0, `${driver} claimGraceSec >= 0`);
      assert.equal(typeof mod.includeMaxTokens, 'boolean', `${driver} includeMaxTokens is boolean`);
      for (const name of DELEGATED_FNS) {
        assert.equal(typeof mod[name], 'function', `${driver} must export ${name} as a function`);
      }
      if (activation.supportsTokenSentinel) {
        for (const name of SENTINEL) {
          assert.equal(typeof mod[name], 'function', `${driver} must export sentinel ${name}`);
        }
      } else {
        for (const name of ['checkTokenDue', 'finishTokenRefresh']) {
          assert.equal(name in mod, false, `${driver} (no sentinel) must not export ${name}`);
        }
      }
    }
  }
});

test('non-activation drivers (deepseek/openai/dashscope) resolve null with no module on disk', async () => {
  for (const driver of NON_ACTIVATION) {
    const manifest = listManifests().find((m) => m.driver === driver);
    assert.equal(manifest.capabilities.activation, false);
    assert.equal(await loadActivationDriver(driver), null);
    assert.equal(existsSync(join(here, `../src/providers/${driver}/activation.js`)), false);
  }
});

test('direct drivers (glm/codex) export the in-process activation surface', async () => {
  for (const driver of DIRECT) {
    const manifest = listManifests().find((m) => m.driver === driver);
    const mod = await loadActivationDriver(driver);
    assert.equal(typeof mod.activate, 'function');
    assert.equal(typeof mod.isQuotaCapFailure, 'function');
    assert.equal(typeof mod.selectModel, 'function');
    assert.equal(typeof mod.validateModel, 'function');
    assert.ok(mod.selectModel.length <= 1, `${driver}.selectModel destructures a single opts argument`);
    assert.equal('claimPrefix' in mod, false);
    assert.equal('checkTokenDue' in mod, false);
    assert.equal('finishTokenRefresh' in mod, false);
    assert.ok(validateActivationModule(manifest, mod));
  }
});

test('claude (delegated + sentinel) and gemini (delegated, no sentinel) satisfy their contracts', async () => {
  const claudeMod = await loadActivationDriver('claude');
  assert.equal(claudeMod.runner, 'host-cli');
  assert.equal(claudeMod.claimPrefix, 'cl');
  assert.equal(claudeMod.defaultCliTimeoutSec, 180);
  assert.equal(claudeMod.claimGraceSec, 0);
  assert.equal(claudeMod.includeMaxTokens, true);
  for (const name of SENTINEL) {
    assert.equal(typeof claudeMod[name], 'function', `claude must export ${name}`);
  }
  assert.equal('activate' in claudeMod, false);

  const geminiMod = await loadActivationDriver('gemini');
  assert.equal(geminiMod.runner, 'collector-cli');
  assert.equal(geminiMod.claimPrefix, 'gm');
  assert.equal(geminiMod.defaultCliTimeoutSec, 90);
  assert.equal(geminiMod.claimGraceSec, 330);
  assert.equal(geminiMod.includeMaxTokens, false);
  for (const name of DELEGATED_FNS) {
    assert.equal(typeof geminiMod[name], 'function', `gemini must export ${name}`);
  }
  assert.equal('activate' in geminiMod, false);
  assert.equal('checkTokenDue' in geminiMod, false);
  assert.equal('finishTokenRefresh' in geminiMod, false);
});

test('unknown driver still throws TypeError from the activation loader', async () => {
  await assert.rejects(() => loadActivationDriver('nope'), { name: 'TypeError', message: /Unknown provider driver: nope/ });
});

test('activation drivers statically import only shared helpers (no gateway/monitor/sibling imports)', () => {
  for (const driver of [...DIRECT, ...DELEGATED]) {
    const source = readFileSync(join(here, `../src/providers/${driver}/activation.js`), 'utf8');
    const specifiers = [...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    assert.ok(specifiers.length > 0, `${driver}/activation.js must import its shared helpers`);
    for (const spec of specifiers) {
      assert.ok(spec.startsWith('../shared/') || spec.startsWith('node:'),
        `${driver}/activation.js imports ${spec} — only ../shared/* (and node: builtins) are allowed`);
    }
    assert.equal(/\/\.\.\/(?:glm|codex|claude|gemini|deepseek|openai|dashscope)\//.test(source.replaceAll('../shared/', '')), false,
      `${driver}/activation.js must not import a sibling driver`);
  }
});

// ── Lazy-load isolation (R1 / PLAN §2.1.2) ──────────────────────────────────
// Spawns a fresh node subprocess that registers module resolution hooks,
// imports the entry module, and reports every module resolved while building
// the graph. A module can only be evaluated if it is first resolved, so zero
// activation.js resolutions prove zero evaluations — the sanity asserts below
// confirm the hook actually captured index.js's static graph (contract.js,
// registry.js, all seven manifests).

const HOOKS = `
import { appendFileSync } from 'node:fs';

export async function initialize(data) {
  globalThis.__activationIsoLogFile = data.logFile;
}

export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  try { appendFileSync(globalThis.__activationIsoLogFile, resolved.url + '\\n'); } catch { /* best-effort log */ }
  return resolved;
}
`;

const ISOLATE = `
import { register } from 'node:module';
import { readFileSync } from 'node:fs';

const [logFile, entry] = process.argv.slice(2);
register(new URL('./activation-iso-hooks.mjs', import.meta.url), import.meta.url, { data: { logFile } });

const mod = await import(entry);
const resolved = readFileSync(logFile, 'utf8').split('\\n').filter(Boolean);
const activationModules = resolved.filter((u) => /\\/providers\\/[a-z0-9-]+\\/activation\\.js$/.test(u));
process.stdout.write(JSON.stringify({
  drivers: mod.driverNames().length,
  resolvedCount: resolved.length,
  activationModules,
  hasIndex: resolved.some((u) => u.endsWith('/providers/index.js')),
  hasContract: resolved.some((u) => u.endsWith('/providers/contract.js')),
  hasRegistry: resolved.some((u) => u.endsWith('/providers/registry.js')),
  manifests: resolved.filter((u) => /\\/providers\\/[a-z0-9-]+\\/manifest\\.js$/.test(u)).length,
}));
`;

test('importing src/providers/index.js resolves and evaluates ZERO activation.js modules', { timeout: 30000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'mg77-iso-'));
  try {
    const logFile = join(dir, 'resolved.log');
    writeFileSync(join(dir, 'activation-iso-hooks.mjs'), HOOKS);
    writeFileSync(join(dir, 'activation-iso-isolate.mjs'), ISOLATE);
    const entry = new URL('../src/providers/index.js', import.meta.url).href;
    const run = spawnSync(process.execPath, [join(dir, 'activation-iso-isolate.mjs'), logFile, entry], { encoding: 'utf8', timeout: 25000 });
    assert.equal(run.status, 0, `isolate subprocess failed: ${run.stderr}`);
    const report = JSON.parse(run.stdout);
    assert.equal(report.drivers, 7, 'registry assembled all seven drivers');
    assert.equal(report.hasIndex, true);
    assert.equal(report.hasContract, true);
    assert.equal(report.hasRegistry, true);
    assert.equal(report.manifests, 7, 'all seven manifest modules were resolved (hook captured the static graph)');
    assert.ok(report.resolvedCount > 10, 'static import graph was non-trivially captured');
    assert.deepEqual(report.activationModules, [], 'no src/providers/*/activation.js module may be resolved (⇒ evaluated) on import');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Config loading isolation ────────────────────────────────────────────────
// Same hooks + a fresh subprocess, but the entry is src/config.js and the
// script additionally calls loadConfig() on a minimal valid config dir: config
// loading (validateConfig → manifest reads) must also evaluate ZERO
// activation.js modules — activation drivers stay behind the registry's lazy
// loaders.

const CONFIG_ISOLATE = `
import { register } from 'node:module';
import { readFileSync } from 'node:fs';

const [logFile, entry, configDir] = process.argv.slice(2);
register(new URL('./activation-iso-hooks.mjs', import.meta.url), import.meta.url, { data: { logFile } });

const { loadConfig } = await import(entry);
const config = loadConfig(configDir);
const resolved = readFileSync(logFile, 'utf8').split('\\n').filter(Boolean);
const activationModules = resolved.filter((u) => /\\/providers\\/[a-z0-9-]+\\/activation\\.js$/.test(u));
process.stdout.write(JSON.stringify({
  providers: config.providers.length,
  driver: config.providers[0].driver,
  resolvedCount: resolved.length,
  activationModules,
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
    apiKeyRef: 'env:MG77_ISO_KEY',
    models: ['glm-4.7'],
  }],
};

test('loading + validating a config via src/config.js resolves and evaluates ZERO activation.js modules', { timeout: 30000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'mg77-iso-config-'));
  try {
    const logFile = join(dir, 'resolved.log');
    writeFileSync(join(dir, 'activation-iso-hooks.mjs'), HOOKS);
    writeFileSync(join(dir, 'activation-iso-config.mjs'), CONFIG_ISOLATE);
    const configDir = join(dir, 'config');
    mkdirSync(configDir);
    writeFileSync(join(configDir, 'config.json'), JSON.stringify(MINIMAL_CONFIG));
    const entry = new URL('../src/config.js', import.meta.url).href;
    const run = spawnSync(process.execPath, [join(dir, 'activation-iso-config.mjs'), logFile, entry, configDir], { encoding: 'utf8', timeout: 25000, env: { ...process.env, MG77_ISO_KEY: 'iso-test-key' } });
    assert.equal(run.status, 0, `config isolate subprocess failed: ${run.stderr}`);
    const report = JSON.parse(run.stdout);
    assert.equal(report.providers, 1, 'config loaded the provider entry');
    assert.equal(report.driver, 'glm');
    assert.equal(report.hasConfig, true, 'src/config.js itself was resolved');
    assert.equal(report.hasYaml, true, 'config static graph (yaml.js) was captured by the hook');
    assert.equal(report.hasProvidersIndex, true, 'manifest reads go through providers/index.js');
    assert.equal(report.manifests, 7, 'all seven manifests resolved for config validation');
    assert.ok(report.resolvedCount > 10, 'static import graph was non-trivially captured');
    assert.deepEqual(report.activationModules, [], 'no src/providers/*/activation.js module may be resolved (⇒ evaluated) while loading config');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
