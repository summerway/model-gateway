#!/usr/bin/env node
// server.js — model-gateway entrypoint.
// Loads config/ (dir from MODEL_GATEWAY_CONFIG_DIR or ./config), builds the
// catalog, starts HTTP + quota probe + window activator + model guard.

import http from 'node:http';
import { join, dirname } from 'node:path';

import { loadConfig, findConfigFile } from './config.js';
import { EventLog } from './events.js';
import { UsageLog } from './monitor/store.js';
import { PricingStore } from './monitor/pricing.js';
import { createRequestHandler } from './gateway/router.js';
import { createAuth } from './auth.js';
import { ConfigChanges } from './admin/config-changes.js';
import { CircuitBreaker } from './gateway/fallback/circuit.js';
import { QuotaProbe } from './ops/jobs/quota-probe.js';
import { WindowActivator, restoreAnchorsFromEvents } from './ops/jobs/window-activator.js';
import { ClaudeUsageSync } from './monitor/claude-usage-sync.js';
import { AgentEndpoints, keyDeviceMismatches } from './monitor/agent-endpoints.js';
import { ModelInbox } from './ops/model-inbox.js';
import { ModelGuard } from './ops/jobs/model-guard.js';
import { CodexResetForecast } from './ops/jobs/codex-reset-forecast.js';
import { createProviderRegistry } from './gateway/providers/registry.js';
import { getManifest } from './providers/index.js';
import { DEMO_DISTRIBUTION, isDemo, installFetchGuard, seedDemo } from './demo.js';
import { ObservedQuotaStore } from './monitor/observed-quota.js';

const demo = isDemo(process.env);
const demoEvents = demo ? new EventLog(500) : null;
if (demo) installFetchGuard(demoEvents);

const configDir = process.env.MODEL_GATEWAY_CONFIG_DIR ?? (demo ? 'config/demo' : 'config');
const configPath = findConfigFile(configDir);
const config = loadConfig(configDir);

// catalog 活引用：reloadCatalog 原地替换（router 持闭包引用）。modelMeta 随
// 目录一起热重载（/v1/models 富化用，与 providers 同源同生命周期）。
const catalog = { providers: config.providers, modelMeta: config.modelMeta };
const events = demoEvents ?? new EventLog(500);
const auth = createAuth(config, { events });
if (auth.mode === 'legacy') events.record('security_legacy_ip_trust', { hint: '配置 gateway.adminKeyRef 以启用 token 鉴权' });

const activeProviders = (cfg) => (cfg.allProviders ?? cfg.providers).filter((p) => p.enabled !== false);
const monitored = activeProviders(config);
const monitorProviders = monitored.filter((p) => p.monitor === true);
// 额度推送型监控位（今天只有 gemini/Antigravity）：驱动清单 capabilities.quota.source
// = 'observed-push' 判定，厂商分支零容忍
let geminiProviderId = monitored.find(p => getManifest(p.driver ?? p.type)?.capabilities?.quota?.source === 'observed-push')?.id ?? 'gemini';

// 用量统计：请求级记录（usage.jsonl，35 天保留）+ 定价（models.dev + config.pricing 覆盖）
const usageLog = new UsageLog(demo ? { file: null, dbFile: null } : {});
// pricing 快照落盘（与 model-guard/claude-sync 状态文件同目录约定）：
// 容器重启 + models.dev 瞬时故障不再清空名录（2026-10-30 事故根因之一）
const pricingCacheFile = process.env.MODEL_PRICING_CACHE_FILE
  ?? (process.env.EVENT_LOG_FILE ? join(dirname(process.env.EVENT_LOG_FILE), 'pricing-cache.json') : undefined);
const pricing = new PricingStore({ overrides: config.pricing, cacheFile: demo ? null : pricingCacheFile });
if (!demo) pricing.start();
const usageCleanupTimer = setInterval(() => usageLog.cleanup(), 24 * 60 * 60 * 1000);
usageCleanupTimer.unref();

// imageGeneration.model 无效名称守卫（models.dev 为名称/属性唯一权威）：
// 启动后校验一次 —— 未收录或非 image 型（如 2026-10 的 gpt-image-1.5 误配：
// 后端 403 两个月无感知）记 config_model_unknown 事件，卡片事件流可见。
pricing.ready.then(() => {
  const ig = config.imageGeneration;
  if (!ig || pricing.lastError) return; // 拉取失败不误报
  const type = pricing.typeFor(ig.model);
  if (type !== 'image') {
    events.record('config_model_unknown', {
      where: 'imageGeneration.model',
      model: ig.model,
      issue: type === null ? 'not in models.dev catalog' : `type is "${type}", expected "image"`,
      hint: 'https://models.dev — 统一以 models.dev 校验模型名与属性',
    });
    console.error(`[model-gateway] imageGeneration.model "${ig.model}" failed models.dev validation (${type === null ? 'unknown' : type})`);
  }
}).catch(() => {});

// codex-reset.com 全局重置预测（纯展示；未启用 → 不拉取，卡片不渲染预测区）
const forecast = demo || config.codexResetForecast?.enabled === false
  ? null
  : new CodexResetForecast(config.codexResetForecast ?? {}).start();

// 应用密钥页 Agent 映射：只读 skills 仓 distribution.json（未配置 → 空映射）
// MG26：每次重读后交叉校验 keys[].device，不一致记 config_key_device_mismatch（同 app×device×原因只记一次）
const reportedMismatch = new Set();
const agentEndpoints = new AgentEndpoints({
  file: config.agentEndpoints?.file ?? null,
  intervalMs: (config.agentEndpoints?.intervalSec ?? 60) * 1000,
  onLoad: (registry) => {
    for (const m of keyDeviceMismatches(config.gateway?.keys, registry)) {
      const id = `${m.app}@${m.device ?? ''}:${m.reason}`;
      if (reportedMismatch.has(id)) continue;
      reportedMismatch.add(id);
      events.record('config_key_device_mismatch', m);
      console.error(`[model-gateway] config_key_device_mismatch: app=${m.app} device=${m.device ?? '-'} reason=${m.reason}`);
    }
  },
});
if (!demo) agentEndpoints.start();
else agentEndpoints.loadText(JSON.stringify(DEMO_DISTRIBUTION));

// codex providers（type:codex）→ 运行时实例（OAuth token 管理）
const registry = createProviderRegistry({
  secretsDir: join(configDir, 'secrets'),
  config,
});
if (demo) {
  // Display synthetic health without loading or fabricating OAuth credentials.
  registry.snapshot = () => Object.fromEntries(config.providers.filter(p => (p.driver ?? p.type) === 'codex')
    .map(p => [p.id, { healthy: true, reason: null }]));
}

// 采集器推送的订阅额度快照（Gemini / Antigravity CLI /usage）：看板展示 + gemini
// 窗口激活器的外部锚点/周额度抑制（快照本身不进 QuotaProbe、不参与路由链序）。
// 落在 EVENT_LOG_FILE 同目录（进程重启后链不空窗）。
const observedQuota = config.observedUsage?.enabled
  ? new ObservedQuotaStore({
      geminiProviderId,
      windowEvents: usageLog,
      file: demo ? null : process.env.OBSERVED_QUOTA_STATE_FILE
        ?? (process.env.EVENT_LOG_FILE ? join(dirname(process.env.EVENT_LOG_FILE), 'observed-quota.json') : join(dirname(configPath), 'observed-quota.json')),
    })
  : null;

const quotaProbe = new QuotaProbe({
  providers: monitored,
  jobs: config.jobs,
  events,
  registry,
  windowEvents: usageLog,
});
const strippedActivate = { ...config.jobs.activate };
for (const key of ['model', 'codexModel', 'claudeModel', 'geminiModel', 'claudeCliTimeoutSec', 'geminiCliTimeoutSec', 'claudeTokenRefreshMarginSec']) {
  delete strippedActivate[key];
}
const activator = new WindowActivator({
  providers: monitored,
  jobs: { ...config.jobs, activate: strippedActivate },
  quotaProbe,
  events,
  registry,
  pricing,
  windowEvents: usageLog,
  notifyCfg: config.notify,
  // gemini 5h 窗口激活：额度快照（外部锚点/周额度抑制；observedUsage 未启用 → null → gemini 不激活）
  observedQuota,
});
// 启动回放：从持久化 activation 事件重建 GLM/codex/claude/gemini 5h 锚点（监控接口
// 有记账延迟，且进程内锚点随重启丢失；claude/gemini 锚点分别回填 quotaProbe / 激活器自身状态）。
if (!demo) restoreAnchorsFromEvents({ providers: monitored, quotaProbe, activator, events });
// model-guard state 持久化路径：MODEL_GUARD_STATE_FILE 优先；否则落在 EVENT_LOG_FILE
// 同目录（生产 compose 已设 EVENT_LOG_FILE=/app/data/events.jsonl，data 是持久卷，
// 零 compose 改动即避开镜像层丢失）；都未设置则用 ModelGuard 默认（config 同目录）
const modelGuardStatePath = process.env.MODEL_GUARD_STATE_FILE
  ?? (process.env.EVENT_LOG_FILE ? join(dirname(process.env.EVENT_LOG_FILE), 'model-guard-state.json') : undefined);
const inbox = new ModelInbox({
  file: demo ? null : process.env.MODEL_INBOX_STATE_FILE ?? join(dirname(modelGuardStatePath ?? configPath), 'model-inbox.json'),
  configPath,
  events,
  notifyCfg: demo ? null : config.notify,
  publicUrl: config.modelInbox.publicUrl,
  onChange: () => reloadCatalog(),
  // 并集校验：models.dev 单一数据源，但 pricing 与 model-guard 各自拉 api.json，
  // pricing 副本可能滞后（24h 刷新）→ 候选已在 guard 巡检快照里即可审批（2026-10 修「目录尚未确认」误拒）
  validateModel: model => pricing.typeFor(model) !== null || Boolean(pricing.nameFor?.(model)) || modelGuard.catalogHas(model),
  metadataFor: model => model ? {
    cost: pricing.costFor(model),
    type: pricing.typeFor(model),
    modalities: pricing.modalitiesFor(model),
  } : null,
});
if (inbox.loadError) events.record('model_inbox_error',{stage:'load',message:'收件箱状态无法读取，管理操作已禁用；模型代理保持运行'});
const modelGuard = new ModelGuard({
  inbox,
  providers: monitored,
  jobs: config.jobs,
  configPath,
  statePath: modelGuardStatePath,
  events,
  notifyCfg: config.notify,
  onChange: () => reloadCatalog(),
});

// Claude Code 会话用量同步：游标状态文件路径解析仿 model-guard 同目录约定
// （生产 EVENT_LOG_FILE=/app/data/events.jsonl → /app/data/claude-usage-sync-state.json）
const claudeSyncStatePath = process.env.CLAUDE_USAGE_SYNC_STATE_FILE
  ?? (process.env.EVENT_LOG_FILE ? join(dirname(process.env.EVENT_LOG_FILE), 'claude-usage-sync-state.json') : undefined);
const claudeUsageSync = !demo && config.claude
  ? new ClaudeUsageSync({
      sessionDir: config.claude.sessionDir,
      usageLog,
      stateFile: claudeSyncStatePath,
    }).start()
  : null;

function reloadCatalog() {
  try {
    const fresh = loadConfig(configDir);
    const active = activeProviders(fresh);
    const nextById = new Map(active.map(provider => [provider.id, provider]));
    const bindingFields = ['driver', 'type', 'credentialFile', 'baseUrl', 'apiKeyRef', 'originator'];
    for (const current of activeProviders(config)) {
      const next = nextById.get(current.id);
      if (next && bindingFields.some(key => next[key] !== current[key])) {
        throw new Error(`provider ${current.id} binding changed; restart required`);
      }
      if (!next && (activator.hasInFlightActivation?.(current.id) ?? activator.hasInFlightClaim(current.id))) {
        throw new Error(`provider ${current.id} has an in-flight activation claim`);
      }
    }
    catalog.providers = fresh.providers;
    catalog.modelMeta = fresh.modelMeta;
    config.allProviders = fresh.allProviders;
    config.claude = fresh.claude;
    config.embeddings = fresh.embeddings;
    monitorProviders.splice(0, monitorProviders.length, ...active.filter(p => p.monitor === true));
    geminiProviderId = active.find(p => getManifest(p.driver ?? p.type)?.capabilities?.quota?.source === 'observed-push')?.id ?? 'gemini';
    if (observedQuota) observedQuota.geminiProviderId = geminiProviderId;
    activator.updateProviders(active);
    // ModelGuard 持有的旧数组引用同步刷新（catalog.providers 被重新赋值后旧引用
    // 会与实际目录脱钩，导致后续 runOnce 的 deployed 基线陈旧；claude 展示位
    // 列表落地后同样在此重建）
    modelGuard.providers = active;
    console.log('[model-gateway] catalog reloaded (model-guard applied changes)');
    return true;
  } catch (e) {
    console.error(`[model-gateway] catalog reload failed: ${e.message}`);
    return false;
  }
}

// provider 熔断器（issue #3）：请求路径失败计数 + 冷却降级；state 惰性建，
// model-guard 热更新目录后新 provider 无需重建实例
const circuitBreaker = new CircuitBreaker({
  providers: config.providers,
  circuit: config.gateway.circuit,
  events,
});

const configChanges = new ConfigChanges({
  configPath, stateFile: inbox.file ?? join(dirname(configPath), 'model-inbox.json'),
  reloadCatalog, events, serial: fn => inbox.serial(fn),
});
const handler = createRequestHandler({
  monitorCacheTtlMs: 15_000, // 看板 /internal/* 读缓存（docs/plan/2026-12-01-dashboard-load-perf.md P1-1）
  configChanges,
  auth,
  config,
  catalog,
  events,
  circuitBreaker,
  quotaStore: {
    snapshot: () => quotaProbe.snapshot(),
    probeIds: () => [...quotaProbe.state.keys()],
    refresh: (id) => demo ? quotaProbe.snapshot()[id] : quotaProbe.refresh(id, { force: true }),
  },
  registry,
  // 激活执行器接口：snapshot 只读；claim/report 由执行器驱动（claude = compose sidecar
  // 真 CLI，gemini = Mac 采集器 agy 拉模式）。demo 模式不发放回合。
  activatorStore: {
    snapshot: () => activator.snapshot(),
    claim: (providerId, body, authCtx) => demo
      ? { due: false, reason: 'demo mode' }
      : activator.claim(providerId, body, authCtx),
    report: (providerId, claimId, outcome, authCtx) => demo
      ? { ok: true, accepted: false, reason: 'demo mode' }
      : activator.report(providerId, claimId, outcome, authCtx),
  },
  // 🛡 装饰联动：model-guard 配置态（enabled/dryRun）进 /internal/dashboard features
  modelGuardStore: modelGuard,
  inboxStore: inbox,
  // codex-reset.com 重置预测（可选注入；enabled:false → null 不注入）
  forecastStore: forecast,
  usageLog,
  pricing,
  monitorProviders,
  agentEndpoints,
  observedQuota,
  // gemini 监控位无配置模型清单：看板模型节点取驱动 observed 能力（fillsMonitorModels
  // + clientId）对应来源近 30 天 observed 用过的模型；非监控位驱动返回空
  observedModels: (id) => {
    const provider = activeProviders(config).find((p) => p.id === id);
    const obs = provider ? getManifest(provider.driver ?? provider.type)?.capabilities?.observed : null;
    return obs?.fillsMonitorModels ? (usageLog?.observedModels({ client: obs.clientId }) ?? []) : [];
  },
});
/** 慢请求日志（P2-3）：/internal/* 超过 500ms 打一行，排查看板慢时直接看 docker logs。 */
const SLOW_INTERNAL_MS = 500;
const server = http.createServer((req, res) => {
  if (req.url?.startsWith('/internal/')) {
    const t0 = performance.now();
    res.on('finish', () => {
      const ms = performance.now() - t0;
      if (ms > SLOW_INTERNAL_MS) console.log(`[slow] ${req.method} ${req.url.split('?')[0]} ${Math.round(ms)}ms status=${res.statusCode}`);
    });
  }
  Promise.resolve(handler(req, res)).catch((err) => {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: err?.message ?? 'internal error' } }));
    } else {
      res.destroy();
    }
  });
});

server.listen(config.gateway.port, config.gateway.host, async () => {
  const addr = server.address();
  if (demo) {
    seedDemo({ usageLog, events, quotaProbe, activator, inbox, pricing, now: Date.now() });
    console.log('[model-gateway] DEMO MODE — synthetic data, external fetch disabled');
  }
  console.log(`[model-gateway] listening on ${config.gateway.host}:${addr.port} (config: ${configDir})`);
  console.log(`[model-gateway] providers: ${config.providers.map((p) => `${p.id}[${p.type}]`).join(', ')}`);
  if (!demo) {
    await registry.init(); // codex secrets 加载（缺失不致命，fallback 跳过）
    if (config.jobs.probe.enabled) quotaProbe.start();
    if (config.jobs.activate.enabled) activator.start();
    if (config.jobs.modelGuard.enabled) modelGuard.start();
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    quotaProbe.stop();
    activator.stop();
    modelGuard.stop();
    claudeUsageSync?.stop();
    forecast?.stop();
    pricing.stop();
    clearInterval(usageCleanupTimer);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

