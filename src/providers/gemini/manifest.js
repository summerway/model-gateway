// Gemini (Google AI subscription, observed via Antigravity CLI) provider
// driver manifest.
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
  driver: 'gemini',
  displayName: 'Gemini',
  icon: 'gemini',
  role: 'monitor',
  modelsDevProviders: ['google'],
  plan: {
    // trim → strip a leading "Google AI " prefix (prefix-only → null) → trim;
    // a single all-lowercase word (pro/ultra) is title-cased; empty → null.
    normalize: (raw) => {
      const value = String(raw ?? '').trim().replace(/^Google\s+AI\s*/i, '').trim();
      if (!value) return null;
      return /^[a-z]+$/.test(value) ? value[0].toUpperCase() + value.slice(1) : value;
    },
  },
  configSchema: {
    required: [],
    optional: ['enabled', 'displayName', 'plan', 'badge', 'desc', 'activation', 'observed', 'models'],
  },
  capabilities: {
    transport: false,
    quota: {
      kind: 'tiers',
      source: 'observed-push',
      windows: ['5h', 'weekly'],
      supportsSubBuckets: true,
      supportsOnDemandRefresh: true,
      affectsRouting: false,
    },
    activation: {
      mode: 'delegated',
      claimAuth: 'collector',
      windowMs: 5 * 3600 * 1000,
      autoSelectModel: 'cli-catalog',
      supportsTokenSentinel: false,
    },
    discovery: false,
    observed: {
      sourceId: 'antigravity',
      clientId: 'antigravity-cli',
      path: 'antigravity',
      fillsMonitorModels: true,
      providerScopeAliases: ['gemini', 'antigravity'],
    },
    addons: false,
  },
});
