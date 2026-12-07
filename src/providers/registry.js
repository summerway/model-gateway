import {
  REQUIRED_CAPABILITY_SLOTS,
  validateManifest,
  validateQuotaModule,
  validateActivationModule,
  validateTransportModule,
  validateDiscoveryModule,
  validateObservedModule,
} from './contract.js';

function ownLoader(loaders, driver) {
  return loaders && Object.hasOwn(loaders, driver) ? loaders[driver] : undefined;
}

export function createDriverRegistry(manifests = [], {
  quotaLoaders = {},
  activationLoaders = {},
  transportLoaders = {},
  discoveryLoaders = {},
  observedLoaders = {},
  capabilityLoaders = {},
} = {}) {
  const byDriver = new Map();
  for (const manifest of manifests) {
    validateManifest(manifest);
    const { driver } = manifest;
    if (byDriver.has(driver)) throw new TypeError(`Duplicate provider driver: ${driver}`);
    byDriver.set(driver, manifest);
  }
  const manifestList = Object.freeze([...byDriver.values()]);
  const names = Object.freeze([...byDriver.keys()]);

  function getManifest(driver) {
    return byDriver.get(driver) ?? null;
  }

  function requireManifest(driver) {
    const manifest = getManifest(driver);
    if (!manifest) throw new TypeError(`Unknown provider driver: ${String(driver)}`);
    return manifest;
  }

  // Shared cached loader pipeline, identical for every capability slot with a
  // dedicated module: the primary per-slot loader takes precedence over the
  // capabilityLoaders fallback, the default dynamic `./<driver>/<slot>.js`
  // import runs only when neither is provided, and any loader rejection or
  // validation failure evicts the cache entry so the next call retries.
  function lazyLoader(slot, cache, primaryLoaders, validate, isEnabled) {
    return async function load(driver) {
      const manifest = requireManifest(driver);
      if (!isEnabled(manifest)) return null;

      if (!cache.has(driver)) {
        const pending = Promise.resolve().then(() => {
          const load = ownLoader(primaryLoaders, driver) ?? ownLoader(capabilityLoaders[slot], driver);
          return load ? load() : import(`./${driver}/${slot}.js`);
        }).then((mod) => validate(manifest, mod)).catch((error) => {
          cache.delete(driver);
          throw error;
        });
        cache.set(driver, pending);
      }
      return cache.get(driver);
    };
  }

  const quotaCache = new Map();
  const activationCache = new Map();
  const transportCache = new Map();
  const discoveryCache = new Map();
  const observedCache = new Map();
  const slotEnabled = (slot) => (manifest) => manifest.capabilities[slot] !== false;

  const loadQuotaDriver = lazyLoader('quota', quotaCache, quotaLoaders, validateQuotaModule,
    (manifest) => manifest.capabilities.quota !== false && manifest.capabilities.quota.source !== 'none');
  const loadActivationDriver = lazyLoader('activation', activationCache, activationLoaders,
    validateActivationModule, slotEnabled('activation'));
  const loadTransportDriver = lazyLoader('transport', transportCache, transportLoaders,
    validateTransportModule, slotEnabled('transport'));
  const loadDiscoveryDriver = lazyLoader('discovery', discoveryCache, discoveryLoaders,
    validateDiscoveryModule, slotEnabled('discovery'));
  const loadObservedDriver = lazyLoader('observed', observedCache, observedLoaders,
    validateObservedModule, slotEnabled('observed'));

  const slotLoaders = {
    quota: loadQuotaDriver,
    activation: loadActivationDriver,
    transport: loadTransportDriver,
    discovery: loadDiscoveryDriver,
    observed: loadObservedDriver,
  };

  async function loadCapability(driver, slot) {
    const manifest = requireManifest(driver);
    if (!REQUIRED_CAPABILITY_SLOTS.includes(slot)) {
      throw new TypeError(`Unknown provider capability slot: ${String(slot)}`);
    }
    if (manifest.capabilities[slot] === false) return null;
    if (slotLoaders[slot]) return slotLoaders[slot](driver);
    const load = ownLoader(capabilityLoaders[slot], driver);
    return load ? load() : import(`./${driver}/${slot}.js`);
  }

  return {
    getManifest,
    requireManifest,
    hasDriver: (driver) => byDriver.has(driver),
    listManifests: () => manifestList,
    driverNames: () => names,
    loadQuotaDriver,
    loadActivationDriver,
    loadTransportDriver,
    loadDiscoveryDriver,
    loadObservedDriver,
    loadCapability,
  };
}
