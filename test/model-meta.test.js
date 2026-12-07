// model-meta.test.js — /v1/models 目录富化：PricingStore limits 表、
// config.modelMeta 校验（白名单/未知模型/空条目）、跨 provider modalities
// 一致性拒绝、modelMetaSnapshot 合成优先级与 meta_complete 口径。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateConfig } from '../src/config.js';
import { PricingStore } from '../src/monitor/pricing.js';
import { modelMetaSnapshot } from '../src/gateway/model-meta.js';

const VALID = {
  gateway: { keys: ['env:GW_KEY'] },
  providers: [
    {
      id: 'glm',
      driver: 'glm',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
      apiKeyRef: 'env:GLM_KEY',
      activation: { model: 'glm-5.3' },
      models: [
        { id: 'glm-5.3', modalities: ['text'], visionRouting: { strategy: 'reroute', target: 'glm-5.3-flash' } },
        { id: 'glm-5.3-flash', modalities: ['text', 'image'] },
      ],
    },
    {
      id: 'codex',
      driver: 'codex',
      models: ['gpt-6.1-terra'],
    },
  ],
};

/** models.dev 假 api.json：只覆盖 zai/openai（FAMILIES 扫描域）。 */
const API_JSON = {
  zai: {
    models: {
      'glm-5.3': {
        name: 'GLM-5.3', type: 'chat',
        limit: { context: 1000000, output: 131072 },
        modalities: { input: ['text'] },
        cost: { input: 1.4, output: 4.4, cache_read: 0.26 },
      },
      'glm-5.3-flash': {
        name: 'GLM-5.3-Flash', type: 'chat',
        limit: { context: 1000000, output: 131072 },
        modalities: { input: ['text', 'image', 'video', 'pdf'] },
        cost: { input: 0.15, output: 0.5 },
      },
    },
  },
  openai: {
    models: {
      'gpt-6.1-terra': {
        name: 'GPT-6.1 Terra', type: 'chat',
        limit: { context: 1050000, output: 128000 },
        modalities: { input: ['text', 'image', 'pdf'] },
        cost: { input: 1, output: 5, cache_read: 0.05, cache_write: 1.25 },
      },
    },
  },
};

async function pricingStore(overrides = {}, apiJson = API_JSON) {
  const s = new PricingStore({ overrides, fetchFn: async () => ({ ok: true, json: async () => apiJson }) });
  s.start();
  await s.ready;
  return s;
}

test('PricingStore: limits 表收录 limit.context/output，limitsFor 查询', async () => {
  const s = await pricingStore();
  assert.deepEqual(s.limitsFor('glm-5.3'), { context: 1000000, output: 131072 });
  assert.equal(s.limitsFor('no-such-model'), null);
  s.stop();
});

test('PricingStore: limits 随落盘快照持久化（重启加载）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mg-pricing-'));
  const cache = join(dir, 'cache.json');
  const first = new PricingStore({
    cacheFile: cache,
    fetchFn: async () => ({ ok: true, json: async () => API_JSON }),
  });
  first.start();
  await first.ready;
  first.stop();
  const second = new PricingStore({
    cacheFile: cache,
    fetchFn: async () => { throw new Error('offline'); }, // 无网：只能靠快照
  });
  // 构造函数同步 #loadCache
  assert.deepEqual(second.limitsFor('gpt-6.1-terra'), { context: 1050000, output: 128000 });
  rmSync(dir, { recursive: true, force: true });
});

test('validateConfig: modelMeta 合法条目归一化透传（含 x_pi 白名单）', () => {
  const raw = structuredClone(VALID);
  raw.modelMeta = {
    'glm-5.3': {
      contextWindow: 136384,
      maxTokens: 131072,
      reasoning: true,
      x_pi: {
        thinkingLevelMap: { off: 'none', low: 'low', max: 'max' },
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    },
    'gpt-6.1-terra': { input: ['text', 'image', 'pdf'] },
  };
  const cfg = validateConfig(raw);
  assert.equal(cfg.modelMeta['glm-5.3'].contextWindow, 136384);
  assert.equal(cfg.modelMeta['glm-5.3'].reasoning, true);
  assert.deepEqual(cfg.modelMeta['glm-5.3'].x_pi, {
    thinkingLevelMap: { off: 'none', low: 'low', max: 'max' },
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  assert.deepEqual(cfg.modelMeta['gpt-6.1-terra'].input, ['text', 'image', 'pdf']);
  // 缺省 = 空（不产生 undefined 键污染）
  assert.equal(cfg.modelMeta['glm-5.3'].name, undefined);
  assert.equal(cfg.modelMeta['glm-5.3'].input, undefined);
});

test('validateConfig: modelMeta 未知模型 id、空条目、非法形状全部拒绝', () => {
  const raw = structuredClone(VALID);
  raw.modelMeta = {
    'never-declared': { reasoning: true },
    'glm-5.3': {},
    'glm-5.3-flash': { contextWindow: 1.5, reasoning: 'yes', x_pi: { secret: {} }, x_pi2: true, },
    'gpt-6.1-terra': 'oops',
  };
  assert.throws(() => validateConfig(raw), (e) => {
    const msg = e.message;
    return ['never-declared', '[glm-5.3]: empty entry', 'contextWindow', 'reasoning', 'x_pi', 'gpt-6.1-terra']
      .every((frag) => msg.includes(frag));
  });
  // x_pi.cost 形状校验：缺 input / 负数 / 未知键 → 拒绝
  const raw2 = structuredClone(VALID);
  raw2.modelMeta = {
    'glm-5.3': { x_pi: { cost: { output: 1 } } },
    'glm-5.3-flash': { x_pi: { cost: { input: -1, output: 1 } } },
    'gpt-6.1-terra': { x_pi: { cost: { input: 1, output: 1, bogus: 2 } } },
  };
  assert.throws(() => validateConfig(raw2), (e) => {
    const msg = e.message;
    return msg.includes('x_pi.cost') && (msg.match(/x_pi\.cost/g) || []).length === 3;
  });
});

test('validateConfig: 同名模型跨 provider modalities 不一致 → 拒绝', () => {
  const raw = structuredClone(VALID);
  raw.providers[1].models = [
    'gpt-6.1-terra',
    { id: 'glm-5.3', modalities: ['text', 'image'] }, // 与 glm 渠道 ['text'] 冲突
  ];
  assert.throws(() => validateConfig(raw), /glm-5\.3.*modalities differ across providers/);
});

test('modelMetaSnapshot: 覆盖优先级 + reroute 有效输入 + cost 蛇形映射', async () => {
  const s = await pricingStore();
  const glmProvider = validateConfig(structuredClone(VALID)).providers[0];

  // 无覆盖：全部来自 models.dev 基线 + provider 声明
  const base = modelMetaSnapshot('glm-5.3', { owners: [glmProvider], meta: undefined, pricing: s });
  assert.equal(base.name, 'GLM-5.3');
  assert.equal(base.context_window, 1000000);
  assert.equal(base.max_tokens, 131072);
  assert.deepEqual(base.input, ['text', 'image']); // 声明 ['text'] + reroute → 加 image
  assert.equal(base.reasoning, null);
  assert.deepEqual(base.cost, { input: 1.4, output: 4.4, cache_read: 0.26, cache_write: 0 });
  assert.equal(base.meta_complete, true);

  // modelMeta 覆盖优先 + x_pi 透传
  const over = modelMetaSnapshot('glm-5.3', {
    owners: [glmProvider],
    meta: { contextWindow: 136384, reasoning: true, x_pi: { thinkingLevelMap: { max: 'max' } } },
    pricing: s,
  });
  assert.equal(over.context_window, 136384);
  assert.equal(over.reasoning, true);
  assert.deepEqual(over.x_pi, { thinkingLevelMap: { max: 'max' } });

  // 裸字符串声明（defs ['text']）+ meta.input 覆盖；models.dev 兜底过滤 video
  const codexProvider = validateConfig(structuredClone(VALID)).providers[1];
  const terra = modelMetaSnapshot('gpt-6.1-terra', { owners: [codexProvider], meta: undefined, pricing: s });
  assert.deepEqual(terra.input, ['text']); // 裸声明 defs=['text']，models.dev 不参与（provider 已声明）
  const terraMeta = modelMetaSnapshot('gpt-6.1-terra', {
    owners: [codexProvider], meta: { input: ['text', 'image', 'pdf'] }, pricing: s,
  });
  assert.deepEqual(terraMeta.input, ['text', 'image', 'pdf']);

  // models.dev 兜底（无 provider 声明，如 claude 展示位）：video 被过滤出能力域
  const flashOnly = modelMetaSnapshot('glm-5.3-flash', { owners: [], meta: undefined, pricing: s });
  assert.deepEqual(flashOnly.input, ['text', 'image', 'pdf']);

  // 完整缺失（models.dev 未收录 + 无声明）→ meta_complete false、字段 null
  const unknown = modelMetaSnapshot('mystery', { owners: [], meta: undefined, pricing: s });
  assert.equal(unknown.name, null);
  assert.equal(unknown.context_window, null);
  assert.equal(unknown.input, null);
  assert.equal(unknown.cost, null);
  assert.equal(unknown.meta_complete, false);
  s.stop();
});

test('modelMetaSnapshot: pricing 覆盖（config.pricing）优先于 models.dev cost', async () => {
  const s = await pricingStore({ 'glm-5.3': { input: 99, output: 98, cacheRead: 1, cacheWrite: 1 } });
  const glmProvider = validateConfig(structuredClone(VALID)).providers[0];
  const snap = modelMetaSnapshot('glm-5.3', { owners: [glmProvider], meta: undefined, pricing: s });
  assert.deepEqual(snap.cost, { input: 99, output: 98, cache_read: 1, cache_write: 1 });
  s.stop();
});
