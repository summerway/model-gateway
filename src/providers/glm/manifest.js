// GLM provider driver manifest.
//
// Pure metadata module: zero imports from the gateway/ops/monitor/admin
// layers, from sibling drivers, or from any quota module — the lazy loaders
// wired through createDriverRegistry own all runtime module resolution.

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Reflect.ownKeys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

export default deepFreeze({
  driver: 'glm',
  displayName: 'GLM',
  icon: 'glm',
  role: 'routable',
  modelsDevProviders: ['zai', 'zhipuai'],
  planModelsDevProviders: ['zai-coding-plan', 'zhipuai-coding-plan'],
  plan: {
    // trim → strip an optional leading "Coding Plan · " prefix (prefix-only → null) → trim;
    // a single all-lowercase word (lite/pro/max) is title-cased; empty → null.
    normalize: (raw) => {
      const value = String(raw ?? '').trim().replace(/^Coding\s+Plan\s+·\s*/, '').trim();
      if (!value) return null;
      return /^[a-z]+$/.test(value) ? value[0].toUpperCase() + value.slice(1) : value;
    },
  },
  configSchema: {
    required: ['baseUrl', 'apiKeyRef', 'models'],
    optional: ['enabled', 'displayName', 'plan', 'badge', 'desc', 'anthropicBaseUrl', 'fallbackModelMap', 'activation', 'timeoutSec'],
  },
  capabilities: {
    transport: { endpoints: ['chat', 'anthropic'], auth: 'apiKey' },
    quota: {
      kind: 'tiers',
      source: 'active-probe',
      windows: ['5h', 'weekly'],
      supportsSubBuckets: false,
      supportsOnDemandRefresh: false,
      affectsRouting: true,
    },
    activation: {
      mode: 'direct',
      claimAuth: null,
      windowMs: 5 * 3600 * 1000,
      autoSelectModel: 'pricing-catalog',
      supportsTokenSentinel: false,
    },
    discovery: { family: 'glm', retireStrategy: 'probe-1tok' },
    observed: false,
    addons: false,
  },
});
