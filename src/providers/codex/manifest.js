// Codex (OpenAI subscription) provider driver manifest.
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
  driver: 'codex',
  displayName: 'OpenAI',
  icon: 'codex',
  role: 'routable',
  modelsDevProviders: ['openai'],
  plan: {
    // trim; a single all-lowercase word (plus/pro/free/team) is title-cased;
    // empty → null.
    normalize: (raw) => {
      const value = String(raw ?? '').trim();
      if (!value) return null;
      return /^[a-z]+$/.test(value) ? value[0].toUpperCase() + value.slice(1) : value;
    },
  },
  configSchema: {
    required: ['models'],
    optional: ['enabled', 'displayName', 'plan', 'badge', 'desc', 'originator', 'fallbackModelMap', 'activation', 'endpoints', 'addons', 'timeoutSec'],
  },
  capabilities: {
    transport: { endpoints: ['chat', 'responses', 'images'], auth: 'oauth' },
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
    discovery: { family: 'gpt', retireStrategy: 'none' },
    observed: {
      sourceId: 'codex',
      clientId: 'codex-cli',
      path: 'codex-local',
      fillsMonitorModels: false,
      providerScopeAliases: ['codex', 'codex-local'],
    },
    addons: { resetForecast: true },
  },
});
