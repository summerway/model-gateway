export function isTextModelForProvider(provider, model, pricing) {
  const localMods = provider?.modelDefs?.[model];
  if (Array.isArray(localMods) && localMods.length > 0 && !localMods.includes('text')) return false;

  const type = pricing?.typeFor?.(model);
  if (type != null && type !== 'chat' && type !== 'text') return false;
  const remoteMods = pricing?.modalitiesFor?.(model);
  return !(remoteMods?.length > 0 && !remoteMods.includes('text'));
}

export function selectPricingCatalogModel({ provider, pricing } = {}) {
  let best = null;
  let bestPrice = null;
  for (const model of provider?.models ?? []) {
    if (!isTextModelForProvider(provider, model, pricing)) continue;
    const cost = pricing?.costFor?.(model);
    const price = cost == null ? null : (cost.input ?? 0) + (cost.output ?? 0);
    if (best === null || (price !== null && (bestPrice === null || price < bestPrice))) {
      best = model;
      bestPrice = price;
    }
  }
  if (best === null) {
    const fallback = provider?.activation?.fallbackModel ?? null;
    if (fallback && isTextModelForProvider(provider, fallback, pricing)) return { model: fallback, reason: 'fallback_model' };
  }
  return {
    model: best,
    reason: best ? (bestPrice !== null ? 'cheapest_priced' : 'first_unpriced_fallback') : 'no_eligible_text_model',
  };
}

export function validatePricingCatalogModel({ provider, model, pricing } = {}) {
  if (!model || typeof model !== 'string') return { valid: false, reason: 'missing model' };
  if (!isTextModelForProvider(provider, model, pricing)) return { valid: false, reason: 'non-text model' };

  const loaded = pricing && !pricing.lastError && ((pricing.byModel?.size ?? 0) > 0 || (pricing.types?.size ?? 0) > 0);
  if (loaded && provider?.models?.length > 0 && !provider.models.includes(model)
      && pricing.costFor?.(model) == null && pricing.typeFor?.(model) == null && pricing.nameFor?.(model) == null) {
    return { valid: false, reason: 'model not in provider models or models.dev catalog' };
  }
  return { valid: true };
}
