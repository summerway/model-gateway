export const EFFORT_RANK = Object.freeze({ minimal: 0, low: 1, base: 2, medium: 3, high: 4, xhigh: 5 });

export function parseAgyModelsOutput(text) {
  if (typeof text !== 'string') return [];
  if (/^\s*[\[{]/.test(text)) {
    try {
      JSON.parse(text);
      return [];
    } catch {}
  }
  const models = new Set();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([a-z0-9][a-z0-9._-]{1,100})\s{2,}(.+)$/.exec(line.slice(line.lastIndexOf('\r') + 1).trim());
    if (match) models.add(match[1]);
  }
  return [...models];
}

export function normalizeGeminiCliModel(id) {
  const suffix = /-(?:tiered-(minimal|low|medium|high|xhigh|base)|(trial)|(minimal|low|medium|high|xhigh|base))$/.exec(id);
  return suffix
    ? { baseId: id.slice(0, suffix.index), effort: suffix[1] ?? suffix[3] ?? 'base' }
    : { baseId: id, effort: 'base' };
}
