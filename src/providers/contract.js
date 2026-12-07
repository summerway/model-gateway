export const REQUIRED_CAPABILITY_SLOTS = Object.freeze(['transport', 'quota', 'activation', 'discovery', 'observed', 'addons']);
export const PROVIDER_ROLES = Object.freeze(['routable', 'monitor']);
export const QUOTA_KINDS = Object.freeze(['tiers', 'balance', 'none']);
export const QUOTA_SOURCES = Object.freeze(['active-probe', 'observed-push', 'none']);
export const ACTIVATION_MODES = Object.freeze(['direct', 'delegated']);
export const CLAIM_AUTHS = Object.freeze(['admin', 'collector']);
export const AUTO_SELECT_MODELS = Object.freeze(['pricing-catalog', 'cli-catalog']);
export const RETIRE_STRATEGIES = Object.freeze(['probe-1tok', 'models-list', 'none']);

function expect(condition, field, description) {
  if (!condition) throw new TypeError(`${field} ${description}`);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isStringArray(value, predicate = (entry) => typeof entry === 'string') {
  return Array.isArray(value) && Array.from(value).every(predicate);
}

function validateTransport(transport, role) {
  expect(role !== 'monitor', 'capabilities.transport', 'must be false for monitor providers');
  expect(isStringArray(transport.endpoints, isNonEmptyString) && transport.endpoints.length > 0,
    'capabilities.transport.endpoints', 'must be a non-empty array of non-empty strings');
  expect(['apiKey', 'oauth'].includes(transport.auth), 'capabilities.transport.auth', 'must be apiKey or oauth');
}

function validateQuota(quota, role) {
  expect(QUOTA_KINDS.includes(quota.kind), 'capabilities.quota.kind', 'must be tiers, balance, or none');
  expect(QUOTA_SOURCES.includes(quota.source), 'capabilities.quota.source', 'must be active-probe, observed-push, or none');
  expect((quota.kind === 'none') === (quota.source === 'none'), 'capabilities.quota.kind and source', 'must both be none or both be non-none');
  expect(isStringArray(quota.windows), 'capabilities.quota.windows', 'must be an array of strings');
  for (const field of ['supportsSubBuckets', 'supportsOnDemandRefresh', 'affectsRouting']) {
    expect(typeof quota[field] === 'boolean', `capabilities.quota.${field}`, 'must be a boolean');
  }
  expect(role !== 'monitor' || !quota.affectsRouting, 'capabilities.quota.affectsRouting', 'must be false for monitor providers');
  expect(quota.source === 'active-probe' || quota.affectsRouting === false,
    'capabilities.quota.affectsRouting', 'must be false for non-active-probe sources');
}

function validateActivation(activation) {
  expect(ACTIVATION_MODES.includes(activation.mode), 'capabilities.activation.mode', 'must be direct or delegated');
  expect(activation.mode === 'direct' ? activation.claimAuth === null : CLAIM_AUTHS.includes(activation.claimAuth),
    'capabilities.activation.claimAuth', 'must be null for direct mode or admin or collector for delegated mode');
  expect(Number.isFinite(activation.windowMs) && activation.windowMs > 0, 'capabilities.activation.windowMs', 'must be a positive finite number');
  expect(activation.autoSelectModel === false || AUTO_SELECT_MODELS.includes(activation.autoSelectModel),
    'capabilities.activation.autoSelectModel', 'must be pricing-catalog, cli-catalog, or false');
  expect(typeof activation.supportsTokenSentinel === 'boolean', 'capabilities.activation.supportsTokenSentinel', 'must be a boolean');
}

function validateDiscovery(discovery) {
  expect(isNonEmptyString(discovery.family), 'capabilities.discovery.family', 'must be a non-empty string');
  expect(RETIRE_STRATEGIES.includes(discovery.retireStrategy), 'capabilities.discovery.retireStrategy', 'must be probe-1tok, models-list, or none');
}

function validateObserved(observed) {
  for (const field of ['sourceId', 'clientId', 'path']) {
    expect(isNonEmptyString(observed[field]), `capabilities.observed.${field}`, 'must be a non-empty string');
  }
  expect(typeof observed.fillsMonitorModels === 'boolean', 'capabilities.observed.fillsMonitorModels', 'must be a boolean');
  expect(isStringArray(observed.providerScopeAliases), 'capabilities.observed.providerScopeAliases', 'must be an array of strings');
}

function validateAddons(addons) {
  for (const field of Reflect.ownKeys(addons)) {
    expect(typeof addons[field] === 'boolean', `capabilities.addons.${String(field)}`, 'must be a boolean');
  }
}

const capabilityValidators = {
  transport: validateTransport,
  quota: validateQuota,
  activation: validateActivation,
  discovery: validateDiscovery,
  observed: validateObserved,
  addons: validateAddons,
};

export function validateManifest(manifest) {
  expect(isPlainObject(manifest), 'manifest', 'must be a plain object');
  const { driver, displayName, icon, role, modelsDevProviders, plan, configSchema, capabilities } = manifest;
  const slug = /^[a-z0-9][a-z0-9-]*$/;
  expect(typeof driver === 'string' && slug.test(driver), 'manifest.driver', 'must be a lowercase slug');
  expect(isNonEmptyString(displayName), 'manifest.displayName', 'must be a non-empty string');
  expect(typeof icon === 'string' && slug.test(icon), 'manifest.icon', 'must be a lowercase slug');
  expect(PROVIDER_ROLES.includes(role), 'manifest.role', 'must be routable or monitor');
  expect(isStringArray(modelsDevProviders, isNonEmptyString), 'manifest.modelsDevProviders', 'must be an array of non-empty strings');
  expect(isPlainObject(plan) && typeof plan.normalize === 'function', 'manifest.plan.normalize', 'must be a function');
  if (manifest.planModelsDevProviders !== undefined) {
    expect(isStringArray(manifest.planModelsDevProviders, isNonEmptyString),
      'manifest.planModelsDevProviders', 'must be an array of non-empty strings');
  }
  expect(isPlainObject(configSchema), 'manifest.configSchema', 'must be a plain object');
  for (const field of ['required', 'optional']) {
    expect(isStringArray(configSchema[field]), `manifest.configSchema.${field}`, 'must be an array of strings');
  }
  expect(isPlainObject(capabilities), 'manifest.capabilities', 'must be a plain object');
  for (const slot of Reflect.ownKeys(capabilities)) {
    expect(REQUIRED_CAPABILITY_SLOTS.includes(slot), 'manifest.capabilities', `contains unknown slot ${String(slot)}`);
  }
  for (const slot of REQUIRED_CAPABILITY_SLOTS) {
    expect(Object.hasOwn(capabilities, slot) && capabilities[slot] !== undefined,
      `capabilities.${slot}`, 'must be explicitly declared (false if unsupported)');
    const capability = capabilities[slot];
    if (capability === false) continue;
    expect(isPlainObject(capability), `capabilities.${slot}`, 'must be false or a plain object');
    capabilityValidators[slot](capability, role);
  }
  return manifest;
}

export function resolveProviderPlan(manifest, { dynamicLevel, configPlan, badge } = {}) {
  if (isNonEmptyString(dynamicLevel)) {
    const normalized = manifest.plan.normalize(dynamicLevel);
    if (isNonEmptyString(normalized)) {
      const level = dynamicLevel.trim();
      return normalized.trim() === level && /^[a-z]+$/.test(level)
        ? level[0].toUpperCase() + level.slice(1)
        : normalized;
    }
  }
  if (isNonEmptyString(configPlan)) {
    const normalized = manifest.plan.normalize(configPlan);
    if (isNonEmptyString(normalized)) return normalized;
  }
  if (isNonEmptyString(badge)) {
    const segment = badge.split('·').pop().trim();
    if (isNonEmptyString(segment)) {
      const normalized = manifest.plan.normalize(segment);
      if (isNonEmptyString(normalized)) return normalized;
    }
  }
  return null;
}

export function validateQuotaModule(manifest, mod) {
  const source = manifest.capabilities.quota?.source;
  const label = `${manifest.driver} quota module (${source})`;
  if (source === 'active-probe') {
    for (const name of ['isConfigured', 'resolveQuotaBase', 'probe']) {
      expect(typeof mod?.[name] === 'function', label, `must export ${name} as a function`);
    }
  } else if (source === 'observed-push') {
    expect(typeof mod?.normalizeObservedQuota === 'function', label, 'must export normalizeObservedQuota as a function');
    expect(!('probe' in mod), label, 'must not export probe');
  }
  return mod;
}

export function validateActivationModule(manifest, mod) {
  const activation = manifest.capabilities.activation;
  if (activation === false) return null;

  const { mode, supportsTokenSentinel } = activation;
  const label = `${manifest.driver} activation module (${mode})`;
  expect(mod !== null && typeof mod === 'object', label, 'must be a module object');
  const requireFunctions = (...names) => {
    for (const name of names) expect(typeof mod[name] === 'function', label, `must export ${name} as a function`);
  };
  const forbidExports = (...names) => {
    for (const name of names) expect(!(name in mod), label, `must not export ${name}`);
  };
  requireFunctions('isQuotaCapFailure', 'selectModel', 'validateModel');
  if (mode === 'direct') {
    requireFunctions('activate');
    forbidExports('claimPrefix', 'checkTokenDue', 'finishTokenRefresh');
  } else {
    expect(isNonEmptyString(mod.runner), label, 'must export runner as a non-empty string');
    expect(typeof mod.claimPrefix === 'string' && /^[a-z][a-z0-9-]*$/.test(mod.claimPrefix), label,
      'must export claimPrefix as a lowercase slug');
    expect(Number.isFinite(mod.defaultCliTimeoutSec) && mod.defaultCliTimeoutSec > 0, label,
      'must export defaultCliTimeoutSec as a positive finite number');
    expect(Number.isFinite(mod.claimGraceSec) && mod.claimGraceSec >= 0, label,
      'must export claimGraceSec as a non-negative finite number');
    expect(typeof mod.includeMaxTokens === 'boolean', label, 'must export includeMaxTokens as a boolean');
    requireFunctions('readFiveHourReset', 'readQuotaCap', 'shouldBootstrap', 'retainLocalAnchor');
    forbidExports('activate');
    if (supportsTokenSentinel) {
      requireFunctions('isAuthError', 'checkTokenDue', 'finishTokenRefresh', 'tokenSnapshot', 'nextTokenDueAtMs');
    } else {
      forbidExports('checkTokenDue', 'finishTokenRefresh');
    }
  }
  return mod;
}

export function validateTransportModule(manifest, mod) {
  const transport = manifest.capabilities.transport;
  if (transport === false) return null;

  const label = `${manifest.driver} transport module`;
  expect(mod !== null && typeof mod === 'object', label, 'must be a module object');
  expect(Array.isArray(mod.endpoints), `${label} endpoints`, 'must be an array');
  expect(mod.endpoints.length === transport.endpoints.length
    && mod.endpoints.every((endpoint, index) => endpoint === transport.endpoints[index]),
    `${label} endpoints`, 'must match capabilities.transport.endpoints in order');
  expect(mod.auth === transport.auth, `${label} auth`, 'must match capabilities.transport.auth');
  for (const name of ['supportsEndpoint', 'prepareChatBody']) {
    expect(typeof mod[name] === 'function', label, `must export ${name} as a function`);
  }
  if (transport.auth === 'oauth') {
    expect(typeof mod.createRuntime === 'function', label, 'must export createRuntime as a function for oauth auth');
  }
  return mod;
}

export function validateDiscoveryModule(manifest, mod) {
  const discovery = manifest.capabilities.discovery;
  if (discovery === false) return null;

  const label = `${manifest.driver} discovery module`;
  expect(mod !== null && typeof mod === 'object', label, 'must be a module object');
  expect(mod.family === discovery.family, `${label} family`, 'must match capabilities.discovery.family');
  expect(mod.retireStrategy === discovery.retireStrategy, `${label} retireStrategy`,
    'must match capabilities.discovery.retireStrategy');
  expect(isPlainObject(mod.familyDef), `${label} familyDef`, 'must be a plain object');
  const familyDef = mod.familyDef;
  expect(isNonEmptyString(familyDef.modelsdev), `${label} familyDef.modelsdev`, 'must be a non-empty string');
  expect(familyDef.pattern instanceof RegExp, `${label} familyDef.pattern`, 'must be a RegExp');
  expect(isPlainObject(familyDef.tiers), `${label} familyDef.tiers`, 'must be a plain object');
  if (familyDef.planModelsdev !== undefined) {
    expect(isStringArray(familyDef.planModelsdev, isNonEmptyString), `${label} familyDef.planModelsdev`,
      'must be an array of non-empty strings');
  }
  if (familyDef.splitGroup !== undefined) {
    expect(familyDef.splitGroup instanceof RegExp, `${label} familyDef.splitGroup`, 'must be a RegExp');
  }
  if (familyDef.tierFirst !== undefined) {
    expect(typeof familyDef.tierFirst === 'boolean', `${label} familyDef.tierFirst`, 'must be a boolean');
  }
  expect(typeof mod.detectRetired === 'function', label, 'must export detectRetired as a function');
  return mod;
}

export function validateObservedModule(manifest, mod) {
  const observed = manifest.capabilities.observed;
  if (observed === false) return null;

  const label = `${manifest.driver} observed module`;
  expect(mod !== null && typeof mod === 'object', label, 'must be a module object');
  expect(mod.id === observed.sourceId, `${label} id`, 'must match capabilities.observed.sourceId');
  expect(mod.clientId === observed.clientId, `${label} clientId`, 'must match capabilities.observed.clientId');
  expect(mod.path === observed.path, `${label} path`, 'must match capabilities.observed.path');
  expect(Array.isArray(mod.providerScopeAliases)
    && mod.providerScopeAliases.length === observed.providerScopeAliases.length
    && mod.providerScopeAliases.every((alias, index) => alias === observed.providerScopeAliases[index]),
    `${label} providerScopeAliases`, 'must match capabilities.observed.providerScopeAliases');
  for (const name of ['allowModel', 'defaultPaths', 'collect', 'validateBatch']) {
    expect(typeof mod[name] === 'function', label, `must export ${name} as a function`);
  }
  if (mod.quotaHooks !== undefined) {
    expect(isPlainObject(mod.quotaHooks), `${label} quotaHooks`, 'must be a plain object');
  }
  return mod;
}
