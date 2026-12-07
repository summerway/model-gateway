// OpenAI-compatible provider driver manifest.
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
  driver: 'openai',
  displayName: 'OpenAI Compatible',
  icon: 'openai',
  role: 'routable',
  modelsDevProviders: ['openai'],
  plan: {
    // Pay-as-you-go channels carry no subscription tier word: trim only,
    // empty → null.
    normalize: (raw) => (raw && String(raw).trim()) ? String(raw).trim() : null,
  },
  configSchema: {
    required: ['baseUrl', 'apiKeyRef', 'models'],
    optional: ['enabled', 'displayName', 'plan', 'badge', 'desc', 'anthropicBaseUrl', 'fallbackModelMap', 'timeoutSec'],
  },
  capabilities: {
    transport: { endpoints: ['chat', 'anthropic'], auth: 'apiKey' },
    quota: {
      kind: 'none',
      source: 'none',
      windows: [],
      supportsSubBuckets: false,
      supportsOnDemandRefresh: false,
      affectsRouting: false,
    },
    activation: false,
    discovery: false,
    observed: false,
    addons: false,
  },
});
