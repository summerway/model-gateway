// Claude (Anthropic subscription) provider discovery driver.
//
// Pure capability module: zero imports from any other layer or driver.
// Claude retirement is not probed — the subscription tier word is the
// authority, so detectRetired is always a no-op. familyDef mirrors the
// `claude` entry of FAMILIES in model-guard.js so catalog discovery can
// still classify claude model ids (added 2026-11-11 when claude-fable-5-2
// shipped unreported). Frozen per PLAN.md §2.2.

export const familyDef = Object.freeze({
  modelsdev: 'anthropic',
  // claude-<tier>-<version> (version separator '-': 5-2 → 5.2); trailing
  // 8-digit date = same-version snapshot alias
  pattern: /^claude-(opus|sonnet|haiku|fable)-(\d+(?:-\d+)?)(?:-\d{8})?$/,
  tiers: Object.freeze({ opus: 'opus', sonnet: 'sonnet', haiku: 'haiku', fable: 'fable' }),
  // tierFirst family: capture 1=tier, 2=version (opposite of gpt/glm)
  tierFirst: true,
});

export const family = 'claude';
export const retireStrategy = 'none';

/** claude: no retire detection. Always returns []. */
export async function detectRetired() {
  return [];
}
