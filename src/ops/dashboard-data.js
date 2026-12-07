// dashboard-data.js — /internal/dashboard 聚合：provider 卡片（模型、逐模型备用链、额度、
// 熔断相位、激活/守护装饰）+ 最新事件。纯函数，读取各层快照，不产生动作。

import { buildChain, orderChainByQuota, upstreamModel } from '../gateway/chain.js';
import { providerDisplayName } from '../config.js';
import { getManifest, resolveProviderPlan } from '../providers/index.js';
import { normalizeGeminiCliModel } from '../providers/shared/agy-models.js';

// Probe errors can contain upstream bodies, URLs, or credentials. Display only
// known failure categories; detailed diagnostics remain in the server logs.
export function dashboardError(error) {
  if (!error) return null;
  const message = String(error);
  const status = message.match(/\b(?:HTTP\s*|status[:= ]+)([45]\d{2})\b/i)?.[1];
  if (status) return `额度查询返回 HTTP ${status}`;
  if (/timeout|timed out|abort/i.test(message)) return '额度查询超时';
  if (/credentials|api.?key|token|env|unauthori[sz]ed/i.test(message)) return '凭据不可用，请检查服务端认证配置';
  if (/network|fetch failed|ECONN|ENOTFOUND/i.test(message)) return '额度查询网络连接失败';
  return '额度查询失败，请查看服务端日志';
}

const SUCCESS_SAMPLE_TTL_MS = 10 * 60 * 1000; // old traffic is not proof of current routing
const CLI_MODELS_TTL_MS = 24 * 60 * 60 * 1000;

function expireCatalog(cat, nowMs) {
  if (!cat) return null;
  const basisMs = Number.isFinite(cat.fetchedAtMs) ? cat.fetchedAtMs : (Number.isFinite(cat.updatedAt) ? cat.updatedAt : null);
  if (basisMs !== null && nowMs - basisMs > CLI_MODELS_TTL_MS) {
    return { ...cat, models: [], status: 'unavailable', updatedAt: null };
  }
  return cat;
}

/**
 * Quota snapshot → dashboard tier shape (usedPercent + resetsAt, plus windowSeconds when the
 * upstream reports it: codex Free's `fiveHour` slot is really a 30-day window, and display
 * clients label the bar from windowSeconds instead of the slot name).
 */
export function dashTier(tier) {
  // 周额度用尽的 5h 桶标 disabled（usedPercent 可能为 null）：保留标记，
  // 卡片显示「不适用」文案而不是进度条，芯片不按它判定。
  if (tier?.disabled === true) return { usedPercent: tier.usedPercent ?? null, resetsAt: tier.resetsAt ?? null, disabled: true };
  if (!tier || typeof tier.usedPercent !== 'number') return null;
  const out = { usedPercent: tier.usedPercent, resetsAt: tier.resetsAt ?? null };
  if (typeof tier.windowSeconds === 'number') out.windowSeconds = tier.windowSeconds;
  return out;
}

/** Display-safe id slug for derived sub-buckets ('Claude Opus 4.5' → 'claude-opus-4-5'). */
function bucketSlug(label) {
  return String(label ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Unified sub-bucket view of a tiers snapshot: prefer the driver-normalized
 * `tiers.subBuckets`; fall back to deriving the same shape from the legacy
 * `tiers.groups` (gemini) or `tiers.weeklyModels` (claude) arrays when a raw
 * snapshot reaches us without subBuckets (old collectors / unit-test mocks).
 * Returned buckets keep raw tier objects — normalize per window with dashTier.
 */
export function resolveSubBuckets(tiers) {
  // 归一到看板桶形状：窗口字段过 dashTier（幂等，消费者重复应用无害）
  const norm = (s) => ({ id: s?.id ?? (bucketSlug(s?.label) || 'bucket'), label: s?.label ?? '', fiveHour: dashTier(s?.fiveHour), weekly: dashTier(s?.weekly) });
  // 驱动归一的 subBuckets 是权威口径：只看「是否为数组」（显式空数组也算），
  // 不再回退 legacy groups/weeklyModels —— 否则空 subBuckets 会让旧字段重新生效
  if (Array.isArray(tiers?.subBuckets)) return tiers.subBuckets.map(norm);
  if (Array.isArray(tiers?.groups) && tiers.groups.length) {
    return tiers.groups.map((g) => norm({ id: bucketSlug(g?.name) || 'group', label: g?.name ?? '', fiveHour: g?.fiveHour ?? null, weekly: g?.weekly ?? null }));
  }
  if (Array.isArray(tiers?.weeklyModels) && tiers.weeklyModels.length) {
    return tiers.weeklyModels.map((m) => norm({ id: bucketSlug(m?.name ?? m?.model) || 'model', label: m?.name ?? m?.model ?? '', fiveHour: null, weekly: m ?? null }));
  }
  return [];
}

/** One sub-bucket normalized to the dashboard tier shape (windows via dashTier). */
function dashSubBucket(sub) {
  return { id: sub?.id ?? (bucketSlug(sub?.label) || 'bucket'), label: sub?.label ?? '', fiveHour: dashTier(sub?.fiveHour), weekly: dashTier(sub?.weekly) };
}

/**
 * Plan arbitration fallback for providers whose driver has no manifest
 * (unknown driver in unit-test mocks). Mirrors resolveProviderPlan's generic
 * precedence (dynamic level > config plan > badge trailing segment) with no
 * vendor-specific normalization.
 */
function fallbackPlan({ dynamicLevel, configPlan, badge }) {
  const level = typeof dynamicLevel === 'string' ? dynamicLevel.trim() : '';
  if (level) return /^[a-z]+$/.test(level) ? level[0].toUpperCase() + level.slice(1) : level;
  const plan = typeof configPlan === 'string' ? configPlan.trim() : '';
  if (plan) return plan;
  if (typeof badge === 'string' && badge.trim()) return badge.split('·').pop().trim() || null;
  return null;
}

/** 动态分页白名单：dashboard 事件 10/30/50；白名单外回退默认。 */
const EVENTS_LIMITS = [10, 30, 50];

/**
 * Build the /internal/dashboard aggregate: one call returns everything the
 * page renders — provider cards (models + per-model fallback chains + quota)
 * plus the newest 30 events (eventsLimit 白名单 10/30/50）。
 * breaker（可选）注入后：expected 排序反映熔断降级，provider 卡片附 circuit 相位。
 * windowStats（可选注入，MG80）：provider_window_events 聚合（UsageLog.queryWindowStats 快照，
 * internal-routes 经 deps 注入，ops 不 import monitor）；仅 tiers 订阅渠道且快照含该
 * provider 时卡片附带 windowStats，余额渠道/无数据不出现。
 * Pure function over deps; exported for tests.
 */
export function buildDashboardData({ catalog, events, quotaStore, registry, lastSuccess, breaker, eventsLimit = 30, pricing = null, activator = null, modelGuard = null, forecast = null, observedQuota = null, observedModels = null, windowStats = null, now = Date.now }) {
  const nowMs = now();
  const eventsTake = EVENTS_LIMITS.includes(eventsLimit) ? eventsLimit : 30;
  const quotaSnap = quotaStore?.snapshot?.() ?? {};
  // 采集器推送的订阅额度快照（gemini 监控位）：只供卡片展示，不并入 quotaSnap（后者参与链序）
  const observedSnap = observedQuota?.snapshot?.() ?? {};
  const regSnap = registry?.snapshot?.() ?? {};
  const circuitSnap = breaker ? breaker.snapshot() : null;
  // 装饰联动（可选注入）：激活器 per-provider active（⚡ 图标）、model-guard 配置态（🛡 图标）
  const actSnap = activator?.snapshot?.() ?? null;
  const mgSnap = modelGuard?.snapshot?.() ?? null;
  // codex-reset.com 全局重置预测（可选注入；仅 codex 卡片消费）
  const fcSnap = forecast?.snapshot?.() ?? null;

  const providers = catalog.providers.map((p) => {
    // Driver manifest: provider card metadata (icon / plan / quota shape / addon
    // gates) comes from src/providers manifests — no per-vendor branches here.
    const driver = p.driver ?? p.type;
    const manifest = getManifest(driver);
    const dynamicModels = p.monitor && !p.models.length;
    const latestEpoch = dynamicModels ? observedSnap?.[p.id]?.accountEpoch ?? null : null;
    const cliCatalog = dynamicModels ? expireCatalog(actSnap?.[p.id]?.cliCatalog ?? activator?.getCliCatalog?.(p.id), nowMs) : null;
    const quotaCatalog = dynamicModels ? expireCatalog(observedSnap?.[p.id]?.modelsCatalog, nowMs) : null;
    const epochMatches = (entry) => (entry.accountEpoch ?? null) === latestEpoch;
    const discoveryTime = (entry) => entry?.fetchedAtMs ?? entry?.updatedAt ?? -Infinity;
    const [cat] = [cliCatalog, quotaCatalog].filter(Boolean).sort((left, right) =>
      Number(epochMatches(right)) - Number(epochMatches(left)) || discoveryTime(right) - discoveryTime(left));
    const usableCatalog = cat && (!latestEpoch || epochMatches(cat));
    const recentModels = dynamicModels ? observedModels?.(p.id) ?? [] : [];
    const availableModels = {
      status: usableCatalog ? cat.status : 'unavailable',
      models: usableCatalog ? [...new Set(cat.models.map(id => normalizeGeminiCliModel(id).baseId))] : [],
      accountEpoch: latestEpoch ?? cat?.accountEpoch ?? null,
      updatedAt: cat?.updatedAt === null ? null : cat?.updatedAt ?? cat?.fetchedAtMs ?? null,
    };
    const ids = !dynamicModels ? p.models
      : !cat && !latestEpoch ? recentModels
        : ['fresh', 'stale'].includes(availableModels.status) ? availableModels.models : [];
    const models = ids.map((m) => {
      // 监控位模型（claude 订阅展示位）：无调用链，只报 id 与输入能力；
      // 能力优先 config 覆盖，其次 models.dev（modalities.input，与定价同源），缺省 text
      if (p.monitor) {
        return { id: m, modalities: p.modelDefs?.[m] ?? pricing?.modalitiesFor?.(m) ?? ['text'], monitor: true };
      }
      const chain = buildChain(catalog, m);
      const idx = chain.findIndex((c) => c.id === p.id);
      const fallbacks = chain.slice(idx + 1).map((c) => ({ providerId: c.id, provider: providerDisplayName(c), model: upstreamModel(c, m) }));
      const sample = lastSuccess?.get(m);
      const active = sample && Date.now() - Date.parse(sample.at) < SUCCESS_SAMPLE_TTL_MS &&
        chain.some((c) => c.id === sample.providerId && upstreamModel(c, m) === sample.model)
        ? sample : null;
      return {
        id: m,
        modalities: p.modelDefs?.[m] ?? ['text'],
        chainIndex: idx,
        fallbacks,
        chain: chain.map((c) => ({ providerId: c.id, provider: providerDisplayName(c), model: upstreamModel(c, m) })),
        active,
        expected: orderChainByQuota(chain, quotaSnap, { breaker })[0]?.id ?? null,
      };
    });

    // provider 级备用链：各模型 fallback 链展开成 厂商·模型 对（去重；监控位无 fallbacks）
    const fallbacks = [];
    const seen = new Set();
    for (const m of models) {
      for (const f of m.fallbacks ?? []) {
        const key = `${f.provider}/${f.model}`;
        if (!seen.has(key)) {
          seen.add(key);
          fallbacks.push(f);
        }
      }
    }

    let healthy = true;
    let statusReason = null;
    // display-only 伪 provider（向量端点展示位）自带静态健康口径（凭据解析结果）；
    // 真实 provider 仍以 registry 快照为准（后者覆盖）
    if (typeof p.healthy === 'boolean') {
      healthy = p.healthy;
      statusReason = p.statusReason ?? null;
    }
    const reg = regSnap[p.id];
    if (reg && typeof reg.healthy === 'boolean') {
      healthy = reg.healthy;
      statusReason = reg.reason ?? null;
    }

    const q = quotaSnap[p.id] ?? observedSnap[p.id];
    let quota = null;
    if (q && q.ok && q.tiers) {
      // GLM monitor / codex usage / claude oauth usage — all produce tiers (fiveHour/weekly).
      const subBuckets = resolveSubBuckets(q.tiers).map(dashSubBucket);
      // 驱动显式归一的空 subBuckets（tiers.subBuckets: []）原样保留：前端据此
      // 不再回退旧快照的 groups/weeklyModels（权威「无次级桶」口径）
      const explicitSubBuckets = Array.isArray(q.tiers.subBuckets);
      quota = {
        fiveHour: dashTier(q.tiers.fiveHour),
        weekly: dashTier(q.tiers.weekly),
        // 统一次级额度视图：驱动已归一的 subBuckets（gemini 第三方组 5h+周 / claude 分模型周额度）
        ...(subBuckets.length || explicitSubBuckets ? { subBuckets } : {}),
        // claude 周额度分模型明细（scoped 窗口；无则不出现）
        ...(Array.isArray(q.tiers.weeklyModels) && q.tiers.weeklyModels.length
          ? { weeklyModels: q.tiers.weeklyModels }
          : {}),
        // gemini 次级额度组（Antigravity 内 Claude/GPT 第三方模型共享的 5h/周窗口）
        ...(Array.isArray(q.tiers.groups) && q.tiers.groups.length
          ? { groups: q.tiers.groups.map((g) => ({ name: g.name, fiveHour: dashTier(g.fiveHour), weekly: dashTier(g.weekly) })) }
          : {}),
        ...(q.account ? { account: q.account } : {}), // gemini 快照所属账号（脱敏）
        stale: q.stale === true,
        fetchedAt: q.fetchedAt ?? null,
        level: q.level ?? null,
      };
    } else if (q && q.ok && q.balance) {
      // DeepSeek prepaid balance (or any probe with a balance payload).
      quota = {
        balance: q.balance,
        isAvailable: q.isAvailable ?? null,
        stale: q.stale === true,
        fetchedAt: q.fetchedAt ?? null,
      };
    }

    // 套餐标签展示口径（前端直接渲染，不再拼装）：驱动仲裁（resolveProviderPlan）——
    // 动态快照 level > provider 配置 plan > badge「·」分段末段，归一化由各驱动
    // manifest.plan.normalize 负责（gemini 去厂商前缀只留档位词）。未知驱动（单测 mock）
    // 无 manifest → 通用回退，同样不含厂商分支。
    const plan = manifest
      ? resolveProviderPlan(manifest, { dynamicLevel: quota?.level, configPlan: p.plan, badge: p.badge })
      : fallbackPlan({ dynamicLevel: quota?.level, configPlan: p.plan, badge: p.badge });
    // 驱动元数据：卡面 logo 键（icon）与「按需采集」按钮门控
    const supportsOnDemandRefresh = manifest?.capabilities?.quota?.supportsOnDemandRefresh === true;
    // 额度形态：驱动声明（kind: tiers/balance/none→按余额分区）。探测失败、无快照时
    // 前端仍按形态把卡片放进对应分区并显示失败原因，不让渠道从概览上「消失」
    const quotaKind = manifest?.capabilities?.quota
      ? (manifest.capabilities.quota.kind === 'none' ? 'balance' : manifest.capabilities.quota.kind)
      : 'balance';

    return {
      id: p.id,
      displayName: providerDisplayName(p),
      type: p.type,
      driver: driver ?? null,
      monitor: p.monitor === true,
      badge: p.badge ?? null,
      plan,
      icon: manifest?.icon ?? driver ?? null,
      supportsOnDemandRefresh,
      ...(p.desc ? { desc: p.desc } : {}),
      healthy,
      statusReason,
      // 健康依据：有凭据验证记录 → credentials；否则配置静态判定 → configuration（不再上报 unknown）
      healthBasis: reg && typeof reg.healthy === 'boolean' ? 'credentials' : 'configuration',
      quotaKind,
      probe: {
        supported: quotaStore?.probeIds?.().includes(p.id) ?? Object.hasOwn(quotaSnap, p.id),
        ok: q?.ok === true,
        stale: q?.stale === true,
        fetchedAt: q?.fetchedAt ?? null,
        lastError: dashboardError(q?.lastError),
        lastErrorAt: q?.lastErrorAt ?? null,
      },
      // 维度信息在模型行渲染（卡片主体只保留 desc）—— 有声明就透传，不区分驱动
      ...(p.defaultDimensions ? { defaultDimensions: p.defaultDimensions } : {}),
      // monitor 位但流量经网关（/v1/embeddings）：拓扑卡需要这条标记来连线
      ...(p.routable === true ? { routable: true } : {}),
      models,
      ...(dynamicModels && (cat || observedModels) ? { availableModels, recentModels } : {}),
      fallbacks,
      quota,
      // 5h 窗口激活/重置统计（MG80）：仅 tiers 订阅渠道附带（注入的 windowStats 含该
      // provider 才挂，queryWindowStats 只为有事件的渠道出条目）；余额渠道/无数据不出现
      ...(quotaKind === 'tiers' && windowStats?.[p.id] ? { windowStats: windowStats[p.id] } : {}),
      // codex-reset.com 全局重置预测（未注入/拉取失败也是显式字段，前端自渲染）——
      // 门控看驱动 addon 声明（capabilities.addons.resetForecast）
      ...(manifest?.capabilities?.addons?.resetForecast === true && fcSnap ? { resetForecast: fcSnap } : {}),
      // 订阅卡「按需采集」请求态（pending/claimed 都算在途）：面板按钮等待/解除依据（MG61）——
      // 门控看驱动 quota 声明（supportsOnDemandRefresh，当前仅 gemini 观测位）
      ...(supportsOnDemandRefresh && observedQuota?.pendingRequest ? { quotaRequestedAt: observedQuota.pendingRequest(p.id, { now: Date.now() }) } : {}),
      circuit: circuitSnap ? (circuitSnap[p.id] ?? { providerId: p.id, phase: 'closed', failures: 0 }) : null,
      // ⚡ 联动：未注入 activator → null（前端退回不渲染）；snapshot 缺该 provider → active:false
      activation: actSnap ? { active: actSnap[p.id]?.active === true } : null,
      // claude token 哨兵可观测（未注入/驱动未声明 supportsTokenSentinel → 不出现）：排障 401 空窗时看这里
      ...(manifest?.capabilities?.activation?.supportsTokenSentinel === true && actSnap?.[p.id]?.tokenRefresh ? { tokenRefresh: actSnap[p.id].tokenRefresh } : {}),
    };
  });

  // 今日接力切换次数：额度降级（智谱用完切智谱2 这类）+ 请求级 fallback。
  // 不能只靠 events 列表（默认 30 条，会被 vision_placeholder 等高频事件冲掉）
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const todayCount = (t) => events.list({ type: t, limit: 500 }).filter((e) => new Date(e.ts).valueOf() >= dayStart.valueOf()).length;

  return {
    providers,
    events: events.list({ limit: eventsTake }),
    fallbacksToday: todayCount('quota_demoted') + todayCount('fallback'),
    ...(mgSnap ? { features: { modelGuard: mgSnap } } : {}),
  };
}
