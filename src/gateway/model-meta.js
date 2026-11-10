// model-meta.js — /v1/models 目录元数据合成（纯函数，零 IO）。
// 单一数据源纪律（AGENTS.md）：能力/价格/类型基线 = models.dev（经 PricingStore），
// config.modelMeta 只作本地覆盖；此处不做任何硬编码能力清单。
// 字段缺省 null/undefined 而非编造值；meta_complete=false 的条目由拉取端
// （如 pi 扩展）用保守默认兜底并标注。

// 网关对外承诺的能力域（models.dev 兜底值可能含 video 等，超出域的过滤掉）
const KNOWN_MODALITIES = new Set(['text', 'image', 'pdf']);

/**
 * 合成单个 /v1/models 条目的元数据字段。
 * @param {string} id 公开模型 id
 * @param {object} opts
 *   - owners: 声明该模型的 provider 目录条目（catalog.providers 成员；
 *     modalities 跨 provider 一致性已由 validateConfig 保证，取首个即可）
 *   - meta: config.modelMeta[id]（已归一化；可能 undefined）
 *   - pricing: PricingStore 实例（models.dev 四表 + 定价覆盖）
 * @returns 附加字段对象（name/context_window/max_tokens/input/reasoning/cost/x_pi?/meta_complete）
 */
export function modelMetaSnapshot(id, { owners, meta, pricing }) {
  // 输入能力三级：modelMeta.input > provider modelDefs（缺省 ['text']） > models.dev modalities
  const declared = meta?.input
    ?? owners.find((p) => Array.isArray(p.modelDefs?.[id]) && p.modelDefs[id].length)?.modelDefs[id]
    ?? (pricing.modalitiesFor(id) ?? []).filter((m) => KNOWN_MODALITIES.has(m));
  const input = declared && declared.length ? [...declared] : null;
  // visionRouting reroute 存在 = 对外可收图（目标模型已校验 image 能力）→ 有效输入加 image
  const routing = owners.find((p) => p.visionRouting?.[id])?.visionRouting[id];
  if (routing && input && !input.includes('image')) input.push('image');

  const limits = pricing.limitsFor(id);
  const name = meta?.name ?? pricing.nameFor(id) ?? null;
  const contextWindow = meta?.contextWindow ?? limits?.context ?? null;
  const maxTokens = meta?.maxTokens ?? limits?.output ?? null;
  const cost = pricing.costFor(id); // config.pricing 覆盖 > models.dev
  return {
    name,
    context_window: contextWindow,
    max_tokens: maxTokens,
    input,
    reasoning: meta?.reasoning ?? null,
    cost: cost
      ? { input: cost.input, output: cost.output, cache_read: cost.cacheRead, cache_write: cost.cacheWrite }
      : null,
    ...(meta?.x_pi ? { x_pi: meta.x_pi } : {}),
    meta_complete: Boolean(name && contextWindow && maxTokens && input && cost),
  };
}
