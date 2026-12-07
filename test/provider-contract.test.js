import assert from 'node:assert/strict';
import test from 'node:test';
import { REQUIRED_CAPABILITY_SLOTS, resolveProviderPlan, validateManifest } from '../src/providers/contract.js';
import { createDriverRegistry } from '../src/providers/registry.js';
import {
  loadActivationDriver,
  loadDiscoveryDriver,
  loadObservedDriver,
  loadTransportDriver,
  validateActivationModule,
  validateDiscoveryModule,
  validateObservedModule,
  validateTransportModule,
} from '../src/providers/index.js';
import { isTextModelForProvider, selectPricingCatalogModel, validatePricingCatalogModel } from '../src/providers/shared/activation-model.js';
import { EFFORT_RANK, normalizeGeminiCliModel, parseAgyModelsOutput } from '../src/providers/shared/agy-models.js';

function routableManifest() {
  return {
    driver: 'route-driver',
    displayName: 'Route Driver',
    icon: 'route',
    role: 'routable',
    modelsDevProviders: ['route'],
    plan: { normalize: (raw) => raw },
    configSchema: { required: ['id'], optional: ['plan'] },
    capabilities: {
      transport: { endpoints: ['chat'], auth: 'apiKey' },
      quota: {
        kind: 'tiers', source: 'active-probe', windows: ['fiveHour'],
        supportsSubBuckets: false, supportsOnDemandRefresh: false, affectsRouting: true,
      },
      activation: {
        mode: 'direct', claimAuth: null, windowMs: 18_000_000,
        autoSelectModel: 'pricing-catalog', supportsTokenSentinel: false,
      },
      discovery: { family: 'route', retireStrategy: 'models-list' },
      observed: false,
      addons: { resetForecast: true },
    },
  };
}

function monitorManifest() {
  const manifest = routableManifest();
  return {
    ...manifest,
    driver: 'monitor-driver',
    displayName: 'Monitor Driver',
    icon: 'monitor',
    role: 'monitor',
    plan: { normalize: (raw) => raw.replace(/^Google AI /, '').trim() || null },
    capabilities: {
      transport: false,
      quota: { ...manifest.capabilities.quota, source: 'observed-push', affectsRouting: false },
      activation: { ...manifest.capabilities.activation, mode: 'delegated', claimAuth: 'collector' },
      discovery: false,
      observed: {
        sourceId: 'local', clientId: 'local-cli', path: '/sessions',
        fillsMonitorModels: true, providerScopeAliases: ['monitor'],
      },
      addons: false,
    },
  };
}

test('validates routable and monitor manifests', () => {
  for (const manifest of [routableManifest(), monitorManifest()]) {
    assert.deepEqual(validateManifest(manifest), manifest);
  }
});

const modelHooks = {
  isQuotaCapFailure: error => error?.status === 429,
  selectModel: selectPricingCatalogModel,
  validateModel: validatePricingCatalogModel,
};
const directActivation = {
  ...modelHooks,
  activate: async ({ request, model }) => request(model),
};
const delegatedActivation = {
  ...modelHooks,
  runner: 'collector-cli', claimPrefix: 'gm', defaultCliTimeoutSec: 90, claimGraceSec: 0, includeMaxTokens: false,
  readFiveHourReset: quota => quota.fiveHour?.resetAtMs,
  readQuotaCap: quota => quota.weekly?.usedPct,
  shouldBootstrap: quota => quota.fiveHour == null,
  retainLocalAnchor: quota => quota.fiveHour?.resetAtMs == null,
};
const sentinelHooks = {
  isAuthError: error => error?.status === 401,
  checkTokenDue: ({ dueAtMs, now }) => now >= dueAtMs,
  finishTokenRefresh: outcome => outcome.ok,
  tokenSnapshot: token => ({ dueAtMs: token.dueAtMs }),
  nextTokenDueAtMs: token => token.dueAtMs,
};

function assertInvalidActivationExport(manifest, mod, name, value) {
  assert.throws(() => validateActivationModule(manifest, { ...mod, [name]: value }), {
    name: 'TypeError', message: new RegExp(`activation module.*${name}`),
  });
}

test('validates disabled and direct activation modules, including forbidden exports', () => {
  const manifest = routableManifest();
  assert.equal(validateActivationModule(manifest, directActivation), directActivation);
  assert.throws(() => validateActivationModule(manifest, null), { name: 'TypeError', message: /direct.*module object/ });
  for (const name of [...Object.keys(modelHooks), 'activate', 'claimPrefix', 'checkTokenDue', 'finishTokenRefresh']) {
    assertInvalidActivationExport(manifest, directActivation, name, undefined);
  }
  manifest.capabilities.activation = false;
  assert.equal(validateActivationModule(manifest, null), null);
});

test('validates delegated metadata, functions, and both token sentinel branches', () => {
  const manifest = monitorManifest();
  assert.equal(validateActivationModule(manifest, delegatedActivation), delegatedActivation);
  for (const [name, values] of [
    ['runner', [null, ' ']], ['claimPrefix', [42, 'Gm', '-gm']],
    ['defaultCliTimeoutSec', [0, Infinity, '90']], ['claimGraceSec', [-1, Infinity, '0']],
    ['includeMaxTokens', [undefined, 0]],
  ]) {
    for (const value of values) assertInvalidActivationExport(manifest, delegatedActivation, name, value);
  }
  for (const name of [
    ...Object.keys(modelHooks), 'readFiveHourReset', 'readQuotaCap', 'shouldBootstrap', 'retainLocalAnchor',
    'activate', 'checkTokenDue', 'finishTokenRefresh',
  ]) {
    assertInvalidActivationExport(manifest, delegatedActivation, name, undefined);
  }

  manifest.capabilities.activation.supportsTokenSentinel = true;
  const sentinelActivation = { ...delegatedActivation, ...sentinelHooks };
  assert.equal(validateActivationModule(manifest, sentinelActivation), sentinelActivation);
  for (const name of Object.keys(sentinelHooks)) assertInvalidActivationExport(manifest, sentinelActivation, name, undefined);
});

test('activation loading skips disabled drivers and rejects unknown drivers with TypeError', async () => {
  const manifest = routableManifest();
  manifest.capabilities.activation = false;
  const forbidden = { [manifest.driver]: () => assert.fail('disabled capability must not load') };
  const registry = createDriverRegistry([manifest], { activationLoaders: forbidden, capabilityLoaders: { activation: forbidden } });
  assert.equal(await registry.loadActivationDriver(manifest.driver), null);
  assert.equal(await registry.loadCapability(manifest.driver, 'activation'), null);
  assert.equal(await loadActivationDriver('openai'), null);
  await assert.rejects(registry.loadActivationDriver('unknown'), { name: 'TypeError', message: /Unknown.*unknown/ });
});

test('shares the primary activation loader cache across concurrent capability and direct calls', async () => {
  const manifest = routableManifest();
  let calls = 0;
  const registry = createDriverRegistry([manifest], {
    activationLoaders: { [manifest.driver]: async () => {
      calls += 1;
      return directActivation;
    } },
    capabilityLoaders: { activation: { [manifest.driver]: () => assert.fail('primary activation loader must win') } },
  });
  assert.equal(calls, 0);
  const results = await Promise.all([registry.loadActivationDriver(manifest.driver), registry.loadCapability(manifest.driver, 'activation')]);
  for (const mod of results) assert.equal(mod, directActivation);
  assert.equal(await registry.loadActivationDriver(manifest.driver), directActivation);
  assert.equal(calls, 1);
});

test('evicts activation loader and validation failures before retrying the capability override', async () => {
  const manifest = monitorManifest();
  let calls = 0;
  const registry = createDriverRegistry([manifest], {
    capabilityLoaders: { activation: { [manifest.driver]: async () => {
      calls += 1;
      if (calls === 1) throw new Error('transient activation loader failure');
      if (calls === 2) return directActivation;
      return delegatedActivation;
    } } },
  });
  await assert.rejects(registry.loadActivationDriver(manifest.driver), /transient activation loader failure/);
  await assert.rejects(registry.loadCapability(manifest.driver, 'activation'), { name: 'TypeError', message: /delegated.*runner/ });
  assert.equal(await registry.loadActivationDriver(manifest.driver), delegatedActivation);
  assert.equal(await registry.loadCapability(manifest.driver, 'activation'), delegatedActivation);
  assert.equal(calls, 3);
});

function pricingFixture({ costs = [], types = [], names = [], modalities = [], lastError = null } = {}) {
  const byModel = new Map(costs);
  const modelTypes = new Map(types);
  const modelNames = new Map(names);
  const modelModalities = new Map(modalities);
  return {
    byModel, types: modelTypes, lastError,
    costFor: model => byModel.get(model),
    typeFor: model => modelTypes.get(model),
    nameFor: model => modelNames.get(model),
    modalitiesFor: model => modelModalities.get(model),
  };
}

test('rejects local non-text model definitions with missing or unloaded pricing', () => {
  const provider = { models: ['local-image'], modelDefs: { 'local-image': ['image'] } };
  for (const pricing of [null, pricingFixture()]) {
    assert.equal(isTextModelForProvider(provider, 'local-image', pricing), false);
    assert.deepEqual(selectPricingCatalogModel({ provider, pricing }), { model: null, reason: 'no_eligible_text_model' });
    assert.deepEqual(validatePricingCatalogModel({ provider, model: 'local-image', pricing }), {
      valid: false, reason: 'non-text model',
    });
  }
});

test('pricing selection filters local and remote non-text models and sorts price with stable ties', () => {
  const provider = {
    models: ['unpriced-first', 'expensive', 'local-image', 'remote-audio', 'image-input-only', 'cheap-first', 'cheap-second', 'unpriced-last'],
    modelDefs: { 'local-image': ['image'], 'cheap-first': ['text', 'image'], 'unpriced-first': [] },
  };
  const pricing = pricingFixture({
    costs: [['expensive', { input: 2, output: 2 }], ['local-image', {}], ['remote-audio', {}],
      ['image-input-only', {}], ['cheap-first', { output: 1 }], ['cheap-second', { input: 1 }]],
    types: [['remote-audio', 'audio'], ['cheap-first', 'chat'], ['cheap-second', 'text']],
    modalities: [['image-input-only', ['image']], ['cheap-first', ['text', 'image']], ['cheap-second', []]],
  });
  assert.deepEqual(selectPricingCatalogModel({ provider, pricing }), { model: 'cheap-first', reason: 'cheapest_priced' });
  assert.deepEqual(selectPricingCatalogModel({ provider }), { model: 'unpriced-first', reason: 'first_unpriced_fallback' });
  assert.deepEqual(selectPricingCatalogModel(), { model: null, reason: 'no_eligible_text_model' });
  for (const model of ['remote-audio', 'image-input-only']) {
    assert.deepEqual(validatePricingCatalogModel({ provider, model, pricing }), { valid: false, reason: 'non-text model' });
  }
});

test('pricing validation accepts configured and known models; only a loaded catalog rejects unknown models', () => {
  const provider = { models: ['configured'] };
  const pricing = pricingFixture({
    costs: [['priced', {}]], types: [['typed', 'chat']], names: [['named', 'Named']],
  });
  assert.deepEqual(validatePricingCatalogModel(), { valid: false, reason: 'missing model' });
  assert.deepEqual(validatePricingCatalogModel({ model: 123 }), { valid: false, reason: 'missing model' });
  for (const model of ['configured', 'priced', 'typed', 'named']) {
    assert.deepEqual(validatePricingCatalogModel({ provider, model, pricing }), { valid: true });
  }
  for (const catalog of [pricing, pricingFixture({ types: [['typed', 'chat']] })]) {
    assert.deepEqual(validatePricingCatalogModel({ provider, model: 'unknown', pricing: catalog }), {
      valid: false, reason: 'model not in provider models or models.dev catalog',
    });
  }
  assert.deepEqual(validatePricingCatalogModel({ provider: { models: [] }, model: 'unknown', pricing }), { valid: true });
  for (const catalog of [pricingFixture(), { ...pricing, lastError: 'catalog offline' }]) {
    assert.deepEqual(validatePricingCatalogModel({ provider, model: 'unknown', pricing: catalog }), { valid: true });
  }
});

test('parses ordered unique agy model rows and ignores spinner prefixes and other formats', () => {
  const output = 'Available models:\r\nLoading...\r  gemini-x-low  Low effort\r\n'
    + 'gemini-x-tiered-low\t\tTiered effort\nnot-a-row Single separator\n'
    + 'gemini-x-low  Duplicate\n gemini-x-trial   Trial\n';
  assert.deepEqual(parseAgyModelsOutput(output), ['gemini-x-low', 'gemini-x-tiered-low', 'gemini-x-trial']);
  for (const invalid of ['', 'Available models:', '{"models":["gemini-x"]}', '[\ntrue  ,\nfalse\n]']) {
    assert.deepEqual(parseAgyModelsOutput(invalid), []);
  }
});

test('normalizes Gemini CLI effort suffixes and keeps the frozen rank order', () => {
  for (const [id, effort] of [['gemini-x-low', 'low'], ['gemini-x-tiered-low', 'low'], ['gemini-x-trial', 'base'], ['gemini-x', 'base']]) {
    assert.deepEqual(normalizeGeminiCliModel(id), { baseId: 'gemini-x', effort });
  }
  assert.deepEqual(EFFORT_RANK, { minimal: 0, low: 1, base: 2, medium: 3, high: 4, xhigh: 5 });
  assert.ok(Object.isFrozen(EFFORT_RANK));
});

test('requires all six capability slots and rejects unknown slots', () => {
  assert.deepEqual(REQUIRED_CAPABILITY_SLOTS, ['transport', 'quota', 'activation', 'discovery', 'observed', 'addons']);
  for (const slot of REQUIRED_CAPABILITY_SLOTS) {
    const manifest = routableManifest();
    delete manifest.capabilities[slot];
    assert.throws(() => validateManifest(manifest), { name: 'TypeError', message: new RegExp(`capabilities\\.${slot}`) });
    manifest.capabilities[slot] = undefined;
    assert.throws(() => validateManifest(manifest), { name: 'TypeError', message: new RegExp(`capabilities\\.${slot}`) });
  }
  const manifest = routableManifest();
  manifest.capabilities.extra = false;
  assert.throws(() => validateManifest(manifest), { name: 'TypeError', message: /unknown slot extra/ });
});

test('rejects invalid top-level fields and malformed capability fields', () => {
  for (const [field, value] of [
    ['driver', '../route'], ['displayName', ' '], ['icon', 'not a slug'], ['role', 'other'],
    ['modelsDevProviders', ['']], ['plan', {}], ['configSchema', { required: [] }], ['capabilities', []],
  ]) {
    const manifest = { ...routableManifest(), [field]: value };
    assert.throws(() => validateManifest(manifest), { name: 'TypeError', message: new RegExp(`manifest\\.${field}`) });
  }
  for (const [slot, field, value] of [
    ['transport', 'endpoints', []], ['transport', 'auth', 'bearer'],
    ['quota', 'kind', 'metered'], ['quota', 'source', 'reported'], ['quota', 'windows', [5]],
    ['quota', 'supportsSubBuckets', null], ['quota', 'supportsOnDemandRefresh', 0], ['quota', 'affectsRouting', 'yes'],
    ['activation', 'mode', 'automatic'], ['activation', 'windowMs', Infinity], ['activation', 'windowMs', 0],
    ['activation', 'autoSelectModel', true], ['activation', 'supportsTokenSentinel', null],
    ['discovery', 'family', ''], ['discovery', 'retireStrategy', 'delete'],
    ['observed', 'sourceId', ''], ['observed', 'clientId', 1], ['observed', 'path', ' '],
    ['observed', 'fillsMonitorModels', 1], ['observed', 'providerScopeAliases', [null]],
    ['addons', 'resetForecast', 'true'],
  ]) {
    const manifest = slot === 'observed' ? monitorManifest() : routableManifest();
    manifest.capabilities[slot][field] = value;
    assert.throws(() => validateManifest(manifest), { name: 'TypeError', message: new RegExp(`capabilities\\.${slot}\\.${field}`) });
  }
});

test('rejects monitor transport and routing-affecting quota', () => {
  const manifest = monitorManifest();
  manifest.capabilities.transport = routableManifest().capabilities.transport;
  assert.throws(() => validateManifest(manifest), { name: 'TypeError', message: /transport.*monitor/ });
  manifest.capabilities.transport = false;
  manifest.capabilities.quota.affectsRouting = true;
  assert.throws(() => validateManifest(manifest), { name: 'TypeError', message: /affectsRouting.*monitor/ });
});

test('routable manifests cannot route on non-active-probe quota', () => {
  for (const [kind, source] of [['none', 'none'], ['tiers', 'observed-push']]) {
    const manifest = routableManifest();
    Object.assign(manifest.capabilities.quota, { kind, source, windows: [], affectsRouting: true });
    assert.throws(() => validateManifest(manifest), { name: 'TypeError', message: /affectsRouting.*non-active-probe/ });
    manifest.capabilities.quota.affectsRouting = false;
    assert.deepEqual(validateManifest(manifest), manifest);
  }
});

test('requires matching quota kind and source and mode-specific claim auth', () => {
  const manifest = routableManifest();
  for (const [kind, source] of [['none', 'active-probe'], ['tiers', 'none']]) {
    Object.assign(manifest.capabilities.quota, { kind, source });
    assert.throws(() => validateManifest(manifest), { name: 'TypeError', message: /quota.kind and source/ });
  }
  manifest.capabilities.quota = false;
  manifest.capabilities.activation.claimAuth = 'admin';
  assert.throws(() => validateManifest(manifest), { name: 'TypeError', message: /claimAuth.*direct/ });
  manifest.capabilities.activation.mode = 'delegated';
  for (const claimAuth of [undefined, null]) {
    manifest.capabilities.activation.claimAuth = claimAuth;
    assert.throws(() => validateManifest(manifest), { name: 'TypeError', message: /claimAuth.*delegated/ });
  }
});

test('resolves plans in dynamic, configured, then badge priority', () => {
  const manifest = monitorManifest();
  const badge = 'Provider · Region · Google AI Ultra ';
  assert.equal(resolveProviderPlan(manifest, { dynamicLevel: 'Google AI Plus', configPlan: 'Google AI Pro', badge }), 'Plus');
  assert.equal(resolveProviderPlan(manifest, { dynamicLevel: '', configPlan: 'Google AI Pro', badge }), 'Pro');
  assert.equal(resolveProviderPlan(manifest, { dynamicLevel: 'Google AI ', configPlan: 'Google AI Pro', badge }), 'Pro');
  assert.equal(resolveProviderPlan(manifest, { dynamicLevel: null, configPlan: '', badge }), 'Ultra');
  assert.equal(resolveProviderPlan(manifest, { badge: ' Google AI Ultra ' }), 'Ultra');
  assert.equal(resolveProviderPlan(manifest, { dynamicLevel: null, configPlan: ' ', badge: '' }), null);
  assert.equal(resolveProviderPlan(manifest), null);
});

test('title-cases a raw lowercase dynamic level and respects normalized levels', () => {
  const manifest = routableManifest();
  assert.equal(resolveProviderPlan(manifest, { dynamicLevel: 'lite' }), 'Lite');
  assert.equal(resolveProviderPlan(manifest, { dynamicLevel: ' lite ' }), 'Lite');
  assert.equal(resolveProviderPlan(manifest, { configPlan: 'lite' }), 'lite');
  manifest.plan.normalize = (raw) => raw.toLowerCase();
  assert.equal(resolveProviderPlan(manifest, { dynamicLevel: 'LITE' }), 'lite');
});

test('falls back from empty normalized configured plans and skips empty badge segments', () => {
  for (const empty of [null, ' ']) {
    const manifest = routableManifest();
    manifest.plan.normalize = raw => raw === 'invalid' ? empty : raw || 'unexpected';
    assert.equal(resolveProviderPlan(manifest, { configPlan: 'invalid', badge: 'Vendor · Pro' }), 'Pro');
    assert.equal(resolveProviderPlan(manifest, { configPlan: 'invalid', badge: 'Vendor · ' }), null);
  }
});

test('rejects a badge that normalizes to whitespace only', () => {
  const manifest = routableManifest();
  manifest.plan.normalize = () => '   ';
  assert.equal(resolveProviderPlan(manifest, { badge: 'Vendor · Pro' }), null);
});

const activeQuota = {
  isConfigured: (provider) => Boolean(provider.quotaBase),
  resolveQuotaBase: (provider) => provider.quotaBase ?? null,
  probe: async ({ provider, fetch }) => (await fetch(provider.quotaBase)).json(),
};

const observedQuota = {
  normalizeObservedQuota: (snapshot, manifest) => ({ ...snapshot, level: manifest.plan.normalize(snapshot.level) }),
};

test('exposes ordered frozen registry lists and rejects duplicates and unknown drivers', async () => {
  const routable = routableManifest();
  const monitor = monitorManifest();
  const registry = createDriverRegistry([monitor, routable]);
  assert.deepEqual(registry.listManifests(), [monitor, routable]);
  assert.deepEqual(registry.driverNames(), [monitor.driver, routable.driver]);
  assert.ok(Object.isFrozen(registry.listManifests()));
  assert.ok(Object.isFrozen(registry.driverNames()));
  assert.deepEqual(registry.getManifest(monitor.driver), monitor);
  assert.deepEqual(registry.requireManifest(routable.driver), routable);
  assert.equal(registry.hasDriver(monitor.driver), true);
  assert.equal(registry.hasDriver('unknown'), false);
  assert.equal(registry.getManifest('unknown'), null);
  assert.deepEqual(createDriverRegistry().driverNames(), []);
  assert.throws(() => registry.requireManifest('unknown'), { name: 'TypeError', message: /Unknown.*unknown/ });
  await assert.rejects(registry.loadQuotaDriver('unknown'), { name: 'TypeError', message: /Unknown.*unknown/ });
  assert.throws(() => createDriverRegistry([routable, routableManifest()]), { name: 'TypeError', message: /Duplicate.*route-driver/ });
  assert.throws(() => createDriverRegistry([{ ...routable, role: 'other' }]), { name: 'TypeError', message: /manifest.role/ });
});

test('skips loaders for none and disabled quota or capabilities', async () => {
  const none = routableManifest();
  const disabled = { ...monitorManifest(), driver: 'disabled-driver' };
  Object.assign(none.capabilities.quota, { kind: 'none', source: 'none', windows: [], affectsRouting: false });
  disabled.capabilities.quota = false;
  const forbiddenLoader = () => assert.fail('disabled capability must not load');
  const registry = createDriverRegistry([none, disabled], {
    quotaLoaders: { [none.driver]: forbiddenLoader },
    capabilityLoaders: {
      quota: { [disabled.driver]: forbiddenLoader },
      transport: { [disabled.driver]: forbiddenLoader },
    },
  });
  assert.equal(await registry.loadQuotaDriver(none.driver), null);
  assert.equal(await registry.loadQuotaDriver(disabled.driver), null);
  assert.equal(await registry.loadCapability(none.driver, 'quota'), null);
  assert.equal(await registry.loadCapability(disabled.driver, 'quota'), null);
  assert.equal(await registry.loadCapability(disabled.driver, 'transport'), null);
});

test('loads and caches active quota for concurrent and repeated calls', async () => {
  const manifest = routableManifest();
  let calls = 0;
  const registry = createDriverRegistry([manifest], {
    quotaLoaders: {
      [manifest.driver]: async () => {
        calls += 1;
        return activeQuota;
      },
    },
    capabilityLoaders: { quota: { [manifest.driver]: () => assert.fail('primary quota loader must win') } },
  });
  assert.equal(calls, 0);
  const results = await Promise.all([registry.loadQuotaDriver(manifest.driver), registry.loadCapability(manifest.driver, 'quota')]);
  for (const mod of results) assert.equal(mod, activeQuota);
  assert.equal(await registry.loadQuotaDriver(manifest.driver), activeQuota);
  assert.equal(calls, 1);
});

test('rejects active quota without each required export', async () => {
  const manifest = routableManifest();
  for (const name of ['isConfigured', 'resolveQuotaBase', 'probe']) {
    const mod = { ...activeQuota };
    delete mod[name];
    const registry = createDriverRegistry([manifest], { quotaLoaders: { [manifest.driver]: () => mod } });
    await assert.rejects(registry.loadQuotaDriver(manifest.driver), { name: 'TypeError', message: new RegExp(`active-probe.*${name}`) });
  }
});

test('evicts a rejected quota load so the next attempt can succeed', async () => {
  const manifest = routableManifest();
  let calls = 0;
  const registry = createDriverRegistry([manifest], {
    quotaLoaders: {
      [manifest.driver]: async () => {
        calls += 1;
        if (calls === 1) throw new Error('transient loader failure');
        if (calls === 2) return { ...activeQuota, probe: null };
        return activeQuota;
      },
    },
  });
  await assert.rejects(registry.loadQuotaDriver(manifest.driver), /transient loader failure/);
  await assert.rejects(registry.loadQuotaDriver(manifest.driver), { name: 'TypeError', message: /export probe/ });
  assert.equal(await registry.loadQuotaDriver(manifest.driver), activeQuota);
  assert.equal(await registry.loadQuotaDriver(manifest.driver), activeQuota);
  assert.equal(calls, 3);
});

test('loads observed quota via a capability override and validates its exports', async () => {
  const manifest = monitorManifest();
  const registry = createDriverRegistry([manifest], {
    capabilityLoaders: { quota: { [manifest.driver]: () => observedQuota } },
  });
  assert.equal(await registry.loadQuotaDriver(manifest.driver), observedQuota);
  for (const [mod, message] of [
    [{}, /export normalizeObservedQuota/],
    [{ ...observedQuota, probe: activeQuota.probe }, /must not export probe/],
    [{ ...observedQuota, probe: null }, /must not export probe/],
  ]) {
    const invalidRegistry = createDriverRegistry([manifest], { quotaLoaders: { [manifest.driver]: () => mod } });
    await assert.rejects(invalidRegistry.loadQuotaDriver(manifest.driver), { name: 'TypeError', message });
  }
});

test('loads an enabled transport capability lazily through the validated slot override', async () => {
  const manifest = routableManifest();
  const transport = { ...apiKeyTransport };
  let calls = 0;
  const registry = createDriverRegistry([manifest], {
    capabilityLoaders: {
      transport: {
        [manifest.driver]: () => {
          calls += 1;
          return transport;
        },
      },
    },
  });
  assert.equal(calls, 0);
  assert.equal(await registry.loadCapability(manifest.driver, 'transport'), transport);
  assert.equal(calls, 1);
  await assert.rejects(registry.loadCapability(manifest.driver, '../quota'), { name: 'TypeError', message: /Unknown.*slot/ });
});

const apiKeyTransport = {
  endpoints: ['chat'],
  auth: 'apiKey',
  supportsEndpoint: (name) => name === 'chat',
  prepareChatBody: (body) => body,
};

const oauthTransport = {
  endpoints: ['chat'],
  auth: 'oauth',
  supportsEndpoint: (name) => name === 'chat',
  prepareChatBody: (body) => body,
  createRuntime: async ({ secretsDir }) => ({ secretsDir }),
};

const routeDiscovery = {
  family: 'route',
  retireStrategy: 'models-list',
  familyDef: {
    modelsdev: 'route',
    planModelsdev: ['route-coding-plan'],
    pattern: /^route-/,
    tiers: { lite: /-lite$/, pro: /-pro$/ },
    splitGroup: /^(route)-(.+)$/,
    tierFirst: false,
  },
  detectRetired: async () => [],
};

const localObserved = {
  id: 'local',
  clientId: 'local-cli',
  path: '/sessions',
  providerScopeAliases: ['monitor'],
  allowModel: (model) => model.startsWith('route-'),
  defaultPaths: ({ home }) => [`${home}/route/sessions`],
  collect: async () => [],
  validateBatch: (body) => body,
  quotaHooks: { quotaPushPath: '/internal/usage/quota' },
};

test('manifests accept an optional planModelsDevProviders non-empty string array', () => {
  const manifest = routableManifest();
  assert.ok(!('planModelsDevProviders' in manifest));
  assert.deepEqual(validateManifest(manifest), manifest);
  manifest.planModelsDevProviders = ['route-coding-plan'];
  assert.deepEqual(validateManifest(manifest), manifest);
  manifest.planModelsDevProviders = [];
  assert.deepEqual(validateManifest(manifest), manifest);
  for (const value of [[''], ['route', 42], 'route-coding-plan', { 0: 'route' }, null]) {
    const invalid = routableManifest();
    invalid.planModelsDevProviders = value;
    assert.throws(() => validateManifest(invalid), { name: 'TypeError', message: /manifest\.planModelsDevProviders/ });
  }
});

test('validates disabled and apiKey transport modules, including mismatched exports', () => {
  const manifest = routableManifest();
  assert.equal(validateTransportModule(manifest, apiKeyTransport), apiKeyTransport);
  assert.throws(() => validateTransportModule(manifest, null),
    { name: 'TypeError', message: /route-driver transport module must be a module object/ });
  for (const [mod, message] of [
    [{ ...apiKeyTransport, endpoints: null }, /transport module endpoints must be an array/],
    [{ ...apiKeyTransport, endpoints: ['chat', 'anthropic'] }, /transport module endpoints/],
    [{ ...apiKeyTransport, endpoints: ['anthropic'] }, /transport module endpoints/],
    [{ ...apiKeyTransport, endpoints: ['anthropic', 'chat'] }, /transport module endpoints/],
    [{ ...apiKeyTransport, auth: 'oauth' }, /transport module auth/],
    [{ ...apiKeyTransport, supportsEndpoint: undefined }, /transport module must export supportsEndpoint/],
    [{ ...apiKeyTransport, prepareChatBody: null }, /transport module must export prepareChatBody/],
  ]) {
    assert.throws(() => validateTransportModule(manifest, mod), { name: 'TypeError', message });
  }
  manifest.capabilities.transport = false;
  assert.equal(validateTransportModule(manifest, apiKeyTransport), null);
});

test('requires createRuntime only for oauth transport modules', () => {
  const manifest = routableManifest();
  manifest.capabilities.transport = { endpoints: ['chat'], auth: 'oauth' };
  assert.equal(validateTransportModule(manifest, oauthTransport), oauthTransport);
  assert.throws(() => validateTransportModule(manifest, apiKeyTransport),
    { name: 'TypeError', message: /transport module auth/ });
  for (const value of [undefined, null, 'runtime']) {
    assert.throws(() => validateTransportModule(manifest, { ...oauthTransport, createRuntime: value }),
      { name: 'TypeError', message: /transport module must export createRuntime/ });
  }
});

test('validates disabled and full discovery modules including optional familyDef fields', () => {
  const manifest = routableManifest();
  assert.equal(validateDiscoveryModule(manifest, routeDiscovery), routeDiscovery);
  const minimal = { ...routeDiscovery, familyDef: { modelsdev: 'route', pattern: /^route-/, tiers: {} } };
  assert.equal(validateDiscoveryModule(manifest, minimal), minimal);
  assert.throws(() => validateDiscoveryModule(manifest, null),
    { name: 'TypeError', message: /route-driver discovery module must be a module object/ });
  for (const [mod, message] of [
    [{ ...routeDiscovery, family: 'other' }, /discovery module family/],
    [{ ...routeDiscovery, retireStrategy: 'probe-1tok' }, /discovery module retireStrategy/],
    [{ ...routeDiscovery, familyDef: null }, /discovery module familyDef must be a plain object/],
    [{ ...routeDiscovery, detectRetired: undefined }, /discovery module must export detectRetired/],
  ]) {
    assert.throws(() => validateDiscoveryModule(manifest, mod), { name: 'TypeError', message });
  }
  for (const [field, value, message] of [
    ['modelsdev', '', /familyDef\.modelsdev/],
    ['pattern', '/route-/', /familyDef\.pattern/],
    ['tiers', [], /familyDef\.tiers/],
    ['planModelsdev', [''], /familyDef\.planModelsdev/],
    ['planModelsdev', 'route-plan', /familyDef\.planModelsdev/],
    ['splitGroup', 'route', /familyDef\.splitGroup/],
    ['tierFirst', 'false', /familyDef\.tierFirst/],
  ]) {
    const mod = { ...routeDiscovery, familyDef: { ...routeDiscovery.familyDef, [field]: value } };
    assert.throws(() => validateDiscoveryModule(manifest, mod), { name: 'TypeError', message });
  }
  manifest.capabilities.discovery = false;
  assert.equal(validateDiscoveryModule(manifest, routeDiscovery), null);
});

test('validates disabled and observed modules with an optional quotaHooks object', () => {
  const manifest = monitorManifest();
  assert.equal(validateObservedModule(manifest, localObserved), localObserved);
  const bare = { ...localObserved };
  delete bare.quotaHooks;
  assert.equal(validateObservedModule(manifest, bare), bare);
  assert.throws(() => validateObservedModule(manifest, null),
    { name: 'TypeError', message: /monitor-driver observed module must be a module object/ });
  for (const [mod, message] of [
    [{ ...localObserved, id: 'other' }, /observed module id/],
    [{ ...localObserved, clientId: 'other-cli' }, /observed module clientId/],
    [{ ...localObserved, path: '/other' }, /observed module path/],
    [{ ...localObserved, providerScopeAliases: 'monitor' }, /observed module providerScopeAliases/],
    [{ ...localObserved, providerScopeAliases: ['other'] }, /observed module providerScopeAliases/],
    [{ ...localObserved, providerScopeAliases: ['monitor', 'extra'] }, /observed module providerScopeAliases/],
    [{ ...localObserved, allowModel: undefined }, /observed module must export allowModel/],
    [{ ...localObserved, defaultPaths: null }, /observed module must export defaultPaths/],
    [{ ...localObserved, collect: 0 }, /observed module must export collect/],
    [{ ...localObserved, validateBatch: 'yes' }, /observed module must export validateBatch/],
    [{ ...localObserved, quotaHooks: [] }, /observed module quotaHooks must be a plain object/],
  ]) {
    assert.throws(() => validateObservedModule(manifest, mod), { name: 'TypeError', message });
  }
  assert.equal(validateObservedModule(routableManifest(), localObserved), null);
});

test('transport, discovery, and observed loaders skip disabled slots, cache, validate, and evict', async () => {
  for (const { slot, enabled, disabled, valid, invalid, invalidMessage } of [
    {
      slot: 'transport',
      enabled: routableManifest(),
      disabled: monitorManifest(),
      valid: apiKeyTransport,
      invalid: { ...apiKeyTransport, auth: 'oauth' },
      invalidMessage: /transport module auth/,
    },
    {
      slot: 'discovery',
      enabled: routableManifest(),
      disabled: monitorManifest(),
      valid: routeDiscovery,
      invalid: { ...routeDiscovery, family: 'other' },
      invalidMessage: /discovery module family/,
    },
    {
      slot: 'observed',
      enabled: monitorManifest(),
      disabled: routableManifest(),
      valid: localObserved,
      invalid: { ...localObserved, path: '/other' },
      invalidMessage: /observed module path/,
    },
  ]) {
    const loaderName = `load${slot[0].toUpperCase()}${slot.slice(1)}Driver`;

    const forbidden = { [disabled.driver]: () => assert.fail('disabled capability must not load') };
    const skipRegistry = createDriverRegistry([disabled], {
      [`${slot}Loaders`]: forbidden,
      capabilityLoaders: { [slot]: forbidden },
    });
    assert.equal(await skipRegistry[loaderName](disabled.driver), null, `${slot} disabled direct load`);
    assert.equal(await skipRegistry.loadCapability(disabled.driver, slot), null, `${slot} disabled capability load`);

    let calls = 0;
    const cached = createDriverRegistry([enabled], {
      [`${slot}Loaders`]: { [enabled.driver]: async () => {
        calls += 1;
        return valid;
      } },
      capabilityLoaders: { [slot]: { [enabled.driver]: () => assert.fail('primary loader must win') } },
    });
    assert.equal(calls, 0);
    const results = await Promise.all([cached[loaderName](enabled.driver), cached.loadCapability(enabled.driver, slot)]);
    for (const mod of results) assert.equal(mod, valid);
    assert.equal(await cached[loaderName](enabled.driver), valid);
    assert.equal(calls, 1);

    let attempts = 0;
    const evicting = createDriverRegistry([enabled], {
      capabilityLoaders: { [slot]: { [enabled.driver]: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error(`transient ${slot} loader failure`);
        if (attempts === 2) return invalid;
        return valid;
      } } },
    });
    await assert.rejects(evicting[loaderName](enabled.driver), new RegExp(`transient ${slot} loader failure`));
    await assert.rejects(evicting.loadCapability(enabled.driver, slot), { name: 'TypeError', message: invalidMessage });
    assert.equal(await evicting[loaderName](enabled.driver), valid);
    assert.equal(await evicting.loadCapability(enabled.driver, slot), valid);
    assert.equal(attempts, 3);
  }
});

test('transport, discovery, and observed registry loaders reject unknown drivers with TypeError', async () => {
  for (const loader of [loadTransportDriver, loadDiscoveryDriver, loadObservedDriver]) {
    await assert.rejects(loader('unknown'), { name: 'TypeError', message: /Unknown provider driver: unknown/ });
  }
});
