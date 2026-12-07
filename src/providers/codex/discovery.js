// Codex (OpenAI subscription) provider discovery driver.
//
// Pure capability module: zero imports from any other layer or driver. gpt
// family models are served through native OAuth whose models.dev catalog is
// decoupled from actual availability, so retirement is NOT detected —
// detectRetired is always a no-op. familyDef mirrors the `gpt` entry of
// FAMILIES in model-guard.js so catalog discovery (new series / upgrades)
// can still classify gpt model ids. Frozen per PLAN.md §2.2.

export const familyDef = Object.freeze({
  modelsdev: 'openai',
  pattern: /^gpt-(\d+(?:\.\d+)?)-?(sol|luna|astra|terra|pro|mini)?$/,
  tiers: Object.freeze({ sol: 'sol', luna: 'luna', astra: 'astra', terra: 'terra' }),
});

export const family = 'gpt';
export const retireStrategy = 'none';

/** gpt/codex: no retire detection (native OAuth — catalog and actual
 *  availability are decoupled). Always returns []. */
export async function detectRetired() {
  return [];
}
