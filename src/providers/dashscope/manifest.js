// Alibaba Cloud Bailian (DashScope) provider driver manifest.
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
  driver: 'dashscope',
  displayName: '阿里云百炼',
  icon: 'dashscope',
  role: 'routable',
  modelsDevProviders: ['alibaba'],
  plan: {
    // Pay-as-you-go embeddings channel carries no subscription tier word:
    // trim only, empty → null.
    normalize: (raw) => (raw && String(raw).trim()) ? String(raw).trim() : null,
  },
  configSchema: {
    required: ['apiKeyRef', 'workspaceIdRef', 'models'],
    optional: ['enabled', 'displayName', 'plan', 'badge', 'desc', 'region', 'endpoints', 'quota', 'timeoutSec'],
  },
  capabilities: {
    transport: { endpoints: ['embeddings'], auth: 'apiKey' },
    quota: {
      kind: 'balance',
      source: 'active-probe',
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
