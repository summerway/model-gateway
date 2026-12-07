// Registry of observed subscription usage sources.
//
// Entries come from the provider drivers' observed capability modules:
// ids, paths and model filters are manifest-aligned, shared parsing stays
// in src/monitor/{codex,claude,antigravity}-local.js. This module is not
// imported by src/providers/index.js or src/config.js, so the lazy-load
// isolation invariant stays intact. Order is frozen for CLI compatibility:
// ['codex', 'claude-code', 'antigravity'].
import { defaultRegistry } from '../../providers/index.js';

export async function createObservedSourceRegistry(registry = defaultRegistry) {
  const SOURCES = new Map();
  for (const manifest of registry.listManifests()) {
    if (manifest.capabilities.observed === false) continue;
    const mod = await registry.loadObservedDriver(manifest.driver);
    SOURCES.set(mod.id, mod);
  }

  return {
    SOURCES,
    sourceById: (id) => SOURCES.get(id),
    sourceByPath: (path) => [...SOURCES.values()].find((source) => source.path === path),
    quotaPushSources: () => [...SOURCES.values()].filter((source) => source.supportsQuotaPush && source.quotaHooks),
  };
}

const defaultSources = await createObservedSourceRegistry(defaultRegistry);
export const { SOURCES, sourceById, sourceByPath, quotaPushSources } = defaultSources;
