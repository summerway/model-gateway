// driver-phase3-conformance.test.js — MG92: full Phase 3 conformance over ALL
// 7 registered drivers across the transport/discovery/observed capability
// slots, the PLAN.md §2.4 lazy-load isolation invariant (importing
// src/providers/index.js or loading src/config.js evaluates ZERO
// src/providers/*/{quota,activation,transport,discovery,observed}.js
// modules), and the static layering isolation rules for every capability
// driver module on disk.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  listManifests,
  driverNames,
  loadTransportDriver,
  loadDiscoveryDriver,
  loadObservedDriver,
  validateTransportModule,
  validateDiscoveryModule,
  validateObservedModule,
} from '../src/providers/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const providersRoot = join(here, '../src/providers');

const TRANSPORT_ENABLED = ['glm', 'deepseek', 'openai', 'codex', 'dashscope'];
const TRANSPORT_DISABLED = ['claude', 'gemini'];
const DISCOVERY_ENABLED = ['glm', 'deepseek', 'codex', 'claude'];
const DISCOVERY_DISABLED = ['openai', 'dashscope', 'gemini'];
const OBSERVED_ENABLED = ['codex', 'claude', 'gemini'];
const OBSERVED_DISABLED = ['glm', 'deepseek', 'openai', 'dashscope'];

function driverFile(driver, name) {
  return join(providersRoot, driver, name);
}

test('registry exposes exactly the seven drivers', () => {
  const manifests = listManifests();
  assert.equal(manifests.length, 7);
  assert.deepEqual(driverNames(), ['glm', 'deepseek', 'openai', 'codex', 'claude', 'dashscope', 'gemini']);
});

test('transport: enabled drivers load, validate, and match manifest.capabilities.transport', async () => {
  for (const driver of TRANSPORT_ENABLED) {
    const manifest = listManifests().find((m) => m.driver === driver);
    const declared = manifest.capabilities.transport;
    assert.ok(declared !== false, `${driver} declares transport`);
    const mod = await loadTransportDriver(driver);
    assert.ok(mod && typeof mod === 'object', `${driver} transport module resolves`);
    assert.equal(validateTransportModule(manifest, mod), mod, `${driver} satisfies validateTransportModule`);
    assert.deepEqual(mod.endpoints, declared.endpoints, `${driver} endpoints match manifest`);
    assert.equal(mod.auth, declared.auth, `${driver} auth matches manifest`);
    assert.equal(mod.supportsEndpoint(declared.endpoints[0]), true, `${driver} supports its first endpoint`);
    assert.equal(mod.supportsEndpoint('__none__'), false, `${driver} rejects unknown endpoints`);
    assert.equal(typeof mod.prepareChatBody, 'function', `${driver} exports prepareChatBody`);
    if (declared.auth === 'oauth') {
      assert.equal(typeof mod.createRuntime, 'function', `${driver} (oauth) exports createRuntime`);
    }
  }
});

test('transport: disabled drivers (claude/gemini) resolve null with no transport.js on disk', async () => {
  for (const driver of TRANSPORT_DISABLED) {
    const manifest = listManifests().find((m) => m.driver === driver);
    assert.equal(manifest.capabilities.transport, false, `${driver} declares transport:false`);
    assert.equal(await loadTransportDriver(driver), null, `${driver} loader returns null`);
    assert.equal(existsSync(driverFile(driver, 'transport.js')), false,
      `src/providers/${driver}/transport.js must not exist on disk`);
  }
});

test('discovery: enabled drivers load, validate, and match manifest.capabilities.discovery', async () => {
  for (const driver of DISCOVERY_ENABLED) {
    const manifest = listManifests().find((m) => m.driver === driver);
    const declared = manifest.capabilities.discovery;
    assert.ok(declared !== false, `${driver} declares discovery`);
    const mod = await loadDiscoveryDriver(driver);
    assert.ok(mod && typeof mod === 'object', `${driver} discovery module resolves`);
    assert.equal(validateDiscoveryModule(manifest, mod), mod, `${driver} satisfies validateDiscoveryModule`);
    assert.equal(mod.family, declared.family, `${driver} family matches manifest`);
    assert.equal(mod.retireStrategy, declared.retireStrategy, `${driver} retireStrategy matches manifest`);
    assert.ok(Object.isFrozen(mod.familyDef), `${driver} familyDef frozen`);
    assert.equal(typeof mod.detectRetired, 'function', `${driver} exports detectRetired`);
  }
});

test('discovery: disabled drivers (openai/dashscope/gemini) resolve null with no discovery.js on disk', async () => {
  for (const driver of DISCOVERY_DISABLED) {
    const manifest = listManifests().find((m) => m.driver === driver);
    assert.equal(manifest.capabilities.discovery, false, `${driver} declares discovery:false`);
    assert.equal(await loadDiscoveryDriver(driver), null, `${driver} loader returns null`);
    assert.equal(existsSync(driverFile(driver, 'discovery.js')), false,
      `src/providers/${driver}/discovery.js must not exist on disk`);
  }
});

test('observed: enabled drivers load, validate, and match manifest.capabilities.observed', async () => {
  for (const driver of OBSERVED_ENABLED) {
    const manifest = listManifests().find((m) => m.driver === driver);
    const declared = manifest.capabilities.observed;
    assert.ok(declared !== false, `${driver} declares observed`);
    const mod = await loadObservedDriver(driver);
    assert.ok(mod && typeof mod === 'object', `${driver} observed module resolves`);
    assert.equal(validateObservedModule(manifest, mod), mod, `${driver} satisfies validateObservedModule`);
    assert.equal(mod.id, declared.sourceId, `${driver} id matches sourceId`);
    assert.equal(mod.clientId, declared.clientId, `${driver} clientId matches manifest`);
    assert.equal(mod.path, declared.path, `${driver} path matches manifest`);
    assert.deepEqual(mod.providerScopeAliases, declared.providerScopeAliases, `${driver} providerScopeAliases match`);
    for (const name of ['allowModel', 'defaultPaths', 'collect', 'validateBatch']) {
      assert.equal(typeof mod[name], 'function', `${driver} exports ${name}`);
    }
  }
});

test('observed: disabled drivers (glm/deepseek/openai/dashscope) resolve null with no observed.js on disk', async () => {
  for (const driver of OBSERVED_DISABLED) {
    const manifest = listManifests().find((m) => m.driver === driver);
    assert.equal(manifest.capabilities.observed, false, `${driver} declares observed:false`);
    assert.equal(await loadObservedDriver(driver), null, `${driver} loader returns null`);
    assert.equal(existsSync(driverFile(driver, 'observed.js')), false,
      `src/providers/${driver}/observed.js must not exist on disk`);
  }
});

// ── Lazy-load isolation (PLAN.md §2.4) ─────────────────────────────────────
// Spawns a fresh node subprocess that registers module resolution hooks,
// imports src/providers/index.js AND src/config.js, and calls
// loadConfig('config/demo'). Every module the hooks report was resolved (and
// therefore evaluated) during the whole run; ZERO of them may be a provider
// capability module (quota/activation/transport/discovery/observed.js) —
// those stay behind the registry's lazy dynamic loaders. Sanity asserts
// confirm the hook captured both static graphs (contract/registry/manifests
// and config/yaml).

const HOOKS = `
import { appendFileSync } from 'node:fs';

export async function initialize(data) {
  globalThis.__phase3IsoLogFile = data.logFile;
}

export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  try { appendFileSync(globalThis.__phase3IsoLogFile, resolved.url + '\\n'); } catch { /* best-effort log */ }
  return resolved;
}
`;

const ISOLATE = `
import { register } from 'node:module';
import { readFileSync } from 'node:fs';

const [logFile, providersEntry, configEntry, configDir] = process.argv.slice(2);
register(new URL('./phase3-iso-hooks.mjs', import.meta.url), import.meta.url, { data: { logFile } });

const providers = await import(providersEntry);
const { loadConfig } = await import(configEntry);
const config = loadConfig(configDir);
const resolved = readFileSync(logFile, 'utf8').split('\\n').filter(Boolean);
const capabilityModules = resolved.filter((u) => /\\/providers\\/[a-z0-9-]+\\/(quota|activation|transport|discovery|observed)\\.js$/.test(u));
process.stdout.write(JSON.stringify({
  drivers: providers.driverNames().length,
  providers: config.providers.length,
  providerDrivers: [...new Set(config.providers.map((p) => p.driver))],
  resolvedCount: resolved.length,
  capabilityModules,
  hasProvidersIndex: resolved.some((u) => u.endsWith('/providers/index.js')),
  hasContract: resolved.some((u) => u.endsWith('/providers/contract.js')),
  hasRegistry: resolved.some((u) => u.endsWith('/providers/registry.js')),
  manifests: resolved.filter((u) => /\\/providers\\/[a-z0-9-]+\\/manifest\\.js$/.test(u)).length,
  hasConfig: resolved.some((u) => u.endsWith('/src/config.js')),
  hasYaml: resolved.some((u) => u.endsWith('/src/yaml.js')),
}));
`;

test('importing providers/index.js + loading config/demo resolves and evaluates ZERO capability driver modules', { timeout: 30000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'mg92-iso-'));
  try {
    const logFile = join(dir, 'resolved.log');
    writeFileSync(join(dir, 'phase3-iso-hooks.mjs'), HOOKS);
    writeFileSync(join(dir, 'phase3-iso-isolate.mjs'), ISOLATE);
    const providersEntry = new URL('../src/providers/index.js', import.meta.url).href;
    const configEntry = new URL('../src/config.js', import.meta.url).href;
    const configDir = join(here, '..', 'config', 'demo');
    const run = spawnSync(process.execPath, [join(dir, 'phase3-iso-isolate.mjs'), logFile, providersEntry, configEntry, configDir],
      { encoding: 'utf8', timeout: 25000 });
    assert.equal(run.status, 0, `isolate subprocess failed: ${run.stderr}`);
    const report = JSON.parse(run.stdout);
    assert.equal(report.drivers, 7, 'registry assembled all seven drivers');
    assert.ok(report.providers >= 1, 'config/demo loaded at least one provider');
    assert.ok(report.providerDrivers.length >= 1, 'config providers carry driver slugs');
    assert.equal(report.hasProvidersIndex, true);
    assert.equal(report.hasContract, true);
    assert.equal(report.hasRegistry, true);
    assert.equal(report.manifests, 7, 'all seven manifest modules were resolved (hook captured the providers graph)');
    assert.equal(report.hasConfig, true, 'src/config.js itself was resolved');
    assert.equal(report.hasYaml, true, 'config static graph (yaml.js) was captured by the hook');
    assert.ok(report.resolvedCount > 10, 'static import graph was non-trivially captured');
    assert.deepEqual(report.capabilityModules, [],
      'no src/providers/*/{quota,activation,transport,discovery,observed}.js module may be resolved (⇒ evaluated)');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Static layering isolation (PLAN.md §2.1–§2.3) ───────────────────────────
// Scans every capability driver module on disk for static AND dynamic
// string-literal imports, resolves them relative to the importing file, and
// rejects any that lands inside a forbidden layer directory.

const ALL_DRIVERS = [...driverNames()];

function importSpecifiers(source) {
  const specs = new Set();
  for (const m of source.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)) specs.add(m[1]);
  for (const m of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.add(m[1]);
  for (const m of source.matchAll(/^[ \t]*import\s*['"]([^'"]+)['"]/gm)) specs.add(m[1]);
  return [...specs];
}

function resolvedUnder(file, spec, layer) {
  if (!spec.startsWith('.')) return false;
  const resolved = join(dirname(file), spec);
  return resolved === join(providersRoot, '..', layer) || resolved.startsWith(join(providersRoot, '..', layer) + '/');
}

function scanSource(source, file, layers, label) {
  for (const spec of importSpecifiers(source)) {
    for (const layer of layers) {
      assert.equal(resolvedUnder(file, spec, layer), false,
        `${label} must not import from src/${layer}/: ${spec}`);
    }
  }
}

function assertNoLayerImports(file, layers, label) {
  scanSource(readFileSync(file, 'utf8'), file, layers, label);
}

function driverModules(name) {
  return ALL_DRIVERS
    .filter((driver) => existsSync(driverFile(driver, name)))
    .map((driver) => driverFile(driver, name));
}

test('observed.js modules import ZERO files from src/gateway/, src/ops/, or src/admin/', () => {
  const files = driverModules('observed.js');
  assert.deepEqual(files.map((f) => f.replaceAll('\\', '/')).toSorted(),
    OBSERVED_ENABLED.map((driver) => join(providersRoot, driver, 'observed.js').replaceAll('\\', '/')).toSorted(),
    'exactly the codex/claude/gemini observed drivers exist on disk');
  for (const file of files) assertNoLayerImports(file, ['gateway', 'ops', 'admin'], 'src/providers/*/observed.js');
});

test('discovery.js modules import ZERO files from src/gateway/, src/monitor/, or src/ops/', () => {
  const files = driverModules('discovery.js');
  assert.deepEqual(files.map((f) => f.replaceAll('\\', '/')).toSorted(),
    DISCOVERY_ENABLED.map((driver) => join(providersRoot, driver, 'discovery.js').replaceAll('\\', '/')).toSorted(),
    'exactly the glm/deepseek/codex/claude discovery drivers exist on disk');
  for (const file of files) assertNoLayerImports(file, ['gateway', 'monitor', 'ops'], 'src/providers/*/discovery.js');
});

test('pure transport drivers (shared helper + glm/deepseek/openai) import ZERO files from src/ops/, src/monitor/, or src/gateway/', () => {
  const files = [join(providersRoot, 'shared', 'openai-compat-transport.js'),
    ...['glm', 'deepseek', 'openai'].map((driver) => driverFile(driver, 'transport.js'))];
  for (const file of files) {
    assert.equal(existsSync(file), true, `${file} exists`);
    assertNoLayerImports(file, ['ops', 'monitor', 'gateway'], file.replace(providersRoot, 'src/providers'));
  }
});

test('delegating transport drivers (codex/dashscope) import ZERO files from src/ops/ or src/monitor/', () => {
  for (const driver of ['codex', 'dashscope']) {
    const file = driverFile(driver, 'transport.js');
    assert.equal(existsSync(file), true, `${file} exists`);
    assertNoLayerImports(file, ['ops', 'monitor'], `src/providers/${driver}/transport.js`);
    assert.ok(importSpecifiers(readFileSync(file, 'utf8')).length > 0,
      `src/providers/${driver}/transport.js imports its delegate`);
  }
});

test('layering scanner negative tests: forbidden imports are caught, allowed ones pass', () => {
  const probe = join(providersRoot, 'codex', 'transport.js');
  assert.equal(resolvedUnder(probe, '../../monitor/store.js', 'monitor'), true);
  assert.throws(() => scanSource("import { x } from '../../monitor/store.js';\n", probe, ['ops', 'monitor'], 'probe'),
    /src\/monitor\/: \.\.\/\.\.\/monitor\/store\.js/);
  assert.throws(() => scanSource("const m = await import('../../ops/model-guard.js');\n", probe, ['ops', 'monitor'], 'probe'),
    /src\/ops\/: \.\.\/\.\.\/ops\/model-guard\.js/);
  assert.equal(resolvedUnder(probe, '../../gateway/embeddings.js', 'ops'), false,
    'gateway imports are allowed for delegating transport drivers');
  assert.doesNotThrow(() => scanSource("import { embed } from '../../gateway/embeddings.js';\n", probe, ['ops', 'monitor'], 'probe'));
  assert.equal(resolvedUnder(probe, '../shared/openai-compat-transport.js', 'ops'), false);
  assert.equal(resolvedUnder(join(providersRoot, 'glm', 'transport.js'), '../shared/openai-compat-transport.js', 'gateway'), false);
  assert.equal(resolvedUnder(join(providersRoot, 'openai', 'transport.js'), '../../gateway/embeddings.js', 'gateway'), true,
    'gateway imports stay forbidden for pure transport drivers');
  assert.throws(() => scanSource("import { x } from '../../gateway/embeddings.js';\n",
    join(providersRoot, 'openai', 'transport.js'), ['ops', 'monitor', 'gateway'], 'pure'),
    /src\/gateway\/: \.\.\/\.\.\/gateway\/embeddings\.js/);
});
