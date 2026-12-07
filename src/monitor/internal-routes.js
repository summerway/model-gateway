// internal-routes.js — monitor 层内部端点：/internal/usage（聚合查询）、/internal/usage/daily
// （日聚合，可选 groupBy 维度合并）、/internal/usage/activity（热力图与连续天数统计）、
// /internal/usage/devices（采集设备状态）、/internal/keys（应用密钥状态与今日用量）、
// /internal/usage/observed（Mac 采集器推送的 Codex / Claude Code 本地订阅用量；
// /internal/usage/codex 为兼容别名）。

import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { NOT_HANDLED, extractKey, isInternalRequest, readBody, sendBody, sendJson } from '../http.js';
import { resolveRef, providerDisplayName } from '../config.js';
import { isCodexClient } from './codex-local.js';
import { sourceById } from './sources/index.js';
import { getManifest } from '../providers/index.js';
import { validateSchema } from '../config-schema.js';
import { isPseudoModelId } from './pricing.js';
import { UNMARKED_CLIENT, localDay, normalizeClient } from './store.js';
import { buildDeviceView, normalizeHeartbeat } from './devices.js';

/** usage 明细分页白名单 50/100/200；白名单外回退默认。 */
const LOG_LIMITS = [50, 100, 200];
const observedSchema = JSON.parse(readFileSync(new URL('../../docs/schemas/observed-event.json', import.meta.url), 'utf8'));

/** /internal/usage/daily 的 groupBy 维度 → 日聚合行字段（provider 参数对应行的 providerId）。 */
const GROUP_DIMS = { day: 'day', kind: 'kind', client: 'client', provider: 'providerId', model: 'model', device: 'device' };
const TOPOLOGY_ACTIVITY_DAYS = [1, 3, 7];

const defaultDailyWindow = (nowMs = Date.now()) => ({
  from: localDay(nowMs - 369 * 24 * 60 * 60 * 1000),
  to: localDay(nowMs),
});

const round6 = (v) => Math.round(v * 1e6) / 1e6;

/** 本地日历日加减 n 天（Date 日历运算，跨夏令时不漂移；与 localDay 同口径）。 */
function addLocalDays(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + n);
  return localDay(dt.getTime());
}

export function buildTopologyActivity(rows, { windowDays, from, to, modelOk } = {}) {
  const edges = new Map();
  const models = new Map();
  const accumulate = (groups, key, fields, { requests, tokens, records, day }) => {
    const entry = groups.get(key);
    if (!entry) {
      groups.set(key, { ...fields, requests, tokens, records, lastActiveDay: day });
      return;
    }
    entry.requests += requests;
    entry.tokens += tokens;
    entry.records += records;
    if (day > entry.lastActiveDay) entry.lastActiveDay = day;
  };
  for (const row of rows) {
    const { day, model, providerId } = row;
    if (!providerId || !(from == null || day >= from) || !(to == null || day <= to)) continue;
    const tokens = (row.usage?.input ?? 0) + (row.usage?.output ?? 0) + (row.usage?.cacheRead ?? 0) + (row.usage?.cacheWrite ?? 0);
    const requests = row.requests ?? 0;
    if (!(tokens > 0 || requests > 0)) continue;
    const client = row.client ? normalizeClient(row.client) : null;
    const device = row.device ?? null;
    const kind = row.kind ?? 'served';
    const totals = { requests, tokens, records: row.records ?? 0, day };
    accumulate(edges, JSON.stringify([client, device, kind, providerId]), { client, device, kind, providerId }, totals);
    if (model && !isPseudoModelId(model) && (!modelOk || modelOk(model))) {
      accumulate(models, JSON.stringify([providerId, model]), { providerId, model }, totals);
    }
  }
  const byActivity = (left, right) => right.tokens - left.tokens || right.requests - left.requests;
  const byText = (left, right) => (left ?? '').localeCompare(right ?? '');
  const groupedModels = new Map();
  for (const { providerId, ...model } of models.values()) {
    if (!groupedModels.has(providerId)) groupedModels.set(providerId, []);
    groupedModels.get(providerId).push(model);
  }
  for (const entries of groupedModels.values()) entries.sort((left, right) => byActivity(left, right) || byText(left.model, right.model));
  return {
    windowDays, from, to,
    edges: [...edges.values()].sort((left, right) => byActivity(left, right)
      || byText(left.client, right.client) || byText(left.providerId, right.providerId)
      || byText(left.device, right.device) || byText(left.kind, right.kind)),
    modelsByProvider: Object.fromEntries(groupedModels),
  };
}

/** 统计时间窗：today/yday 按小时桶，7d/30d 按天桶（本地时区）。导出供测试。 */
export function rangeToWindow(range, now = new Date()) {
  const startOfDay = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
  // 24h 滚动窗口（日志›请求明细）：跨零点不断档，区别于 today 的自然日口径
  if (range === '24h') return { from: new Date(now.getTime() - 24 * 60 * 60 * 1000), to: now, unit: 'hour' };
  if (range === 'yday') {
    const to = startOfDay(now);
    return { from: new Date(to.getTime() - 24 * 60 * 60 * 1000), to, unit: 'hour' };
  }
  if (range === '7d' || range === '30d') {
    const days = range === '7d' ? 7 : 30;
    return { from: new Date(now.getTime() - days * 24 * 60 * 60 * 1000), to: now, unit: 'day' };
  }
  return { from: startOfDay(now), to: now, unit: 'hour' }; // today（默认）
}

/**
 * @param {object} ctx — { config, catalog, displayCatalog, usageLog, pricing, keyStates, keyApps, agentEndpoints? }
 */
/** 采集器鉴权（observed / quota 共用）：auth 层已判定（token 模式）→ 沿用其设备绑定；
 *  legacy（IP 信任）模式按设备 keyRef / 共享 apiKeyRef 匹配。 */
function collectorAuth(req, receiver) {
  if (req.mgAuthorized === true || req.mgDevice !== undefined) return { ok: true, device: req.mgDevice };
  const actual = extractKey(req);
  const digest = v => createHash('sha256').update(v).digest();
  const matches = (ref) => {
    const expected = resolveRef(ref);
    return expected && actual && timingSafeEqual(digest(expected), digest(actual));
  };
  const device = receiver.devices?.find((entry) => matches(entry.keyRef));
  if (!device && !matches(receiver.apiKeyRef)) return { ok: false };
  return { ok: true, device: device?.name };
}

export function createMonitorRoutes(ctx) {
  const { config, catalog, displayCatalog, usageLog, pricing, keyStates, keyApps } = ctx;
  /** 渠道归并口径：驱动清单 capabilities.observed.providerScopeAliases（codex = 经网关流量 +
   *  codex-local 订阅直连、gemini/claude 同理并归各自订阅位）；保留独立配置的渠道 ID。 */
  function providerScope(providerId) {
    if (!providerId) return null;
    const configured = displayCatalog?.().providers ?? config.allProviders ?? config.providers ?? catalog?.providers ?? [];
    const configuredIds = new Set(configured.map((p) => p.id));
    const entry = configured.find((p) => p.id === providerId);
    const driver = entry ? (entry.driver ?? entry.type) : (configuredIds.size === 0 ? providerId : null);
    const aliases = driver ? getManifest(driver)?.capabilities?.observed?.providerScopeAliases : null;
    if (!aliases || aliases.length <= 1) return providerId;
    const expanded = [providerId];
    for (const alias of aliases) {
      if (alias === providerId || configuredIds.has(alias)) continue;
      expanded.push(alias);
    }
    return expanded.length > 1 ? expanded : providerId;
  }
  // Agent 映射（distribution.json）；未注入 → 空映射 + 未配置
  const agentSnap = () => ctx.agentEndpoints?.snapshot() ?? { agents: [], devices: [], source: { configured: false, version: null, loadedAt: null, stale: false, error: null } };
  const offlineAfterSec = (config.observedUsage ?? config.codexUsage)?.offlineAfterSec ?? 900;
  const deviceSnapshot = (detail) => {
    const registry = ctx.agentEndpoints?.registry?.() ?? { version: null, agents: [], devices: [] };
    const view = buildDeviceView({ registry, presence: usageLog?.listPresence?.() ?? [], offlineAfterSec, detail });
    return { ...view, offlineAfterSec, source: agentSnap().source };
  };
  // 看板读缓存（2026-12-01，docs/plan/2026-12-01-dashboard-load-perf.md P0-4/P1-1）：纯 TTL，不再按
  // usageLog.revision 失效（每写一条记录就加 1，有流量时几乎不命中）。生产由 server.js 注入 15s；
  // 缺省 0 = 不缓存（测试与嵌入场景「写后立即读」）。
  const cacheTtlMs = Number.isFinite(ctx.cacheTtlMs) && ctx.cacheTtlMs > 0 ? ctx.cacheTtlMs : 0;
  const usageCache = new Map();
  let cachedCatalog = catalog.providers;
  /** 有界 TTL 缓存（最多 max 条，FIFO 淘汰）：get(key, build) 命中未过期 → 旧值，否则 build() 写回。 */
  const ttlCache = (max) => {
    const m = new Map();
    return (key, build) => {
      const hit = m.get(key);
      if (cacheTtlMs && hit && hit.until > Date.now()) return hit.value;
      const value = build();
      if (cacheTtlMs) {
        m.delete(key); // 过期重算：先删再插，刷新淘汰顺序，也不误删别的热点条目
        if (m.size >= max) m.delete(m.keys().next().value);
        m.set(key, { value, until: Date.now() + cacheTtlMs });
      }
      return value;
    };
  };
  // 日聚合原始行（含逐行 cost）共享：5 个 daily?groupBy= + activity 同一窗口只读一次 SQLite、计价一次。
  // 行对象被多个请求共享，消费方只读不改。
  const dailyCache = ttlCache(16);
  const dailyRowsOf = (args) => dailyCache(JSON.stringify([args, pricing?.fetchedAt ?? null]), () => {
    const costOf = pricing ? (r) => pricing.costOf(r.usage, r.model, r.upstreamModel) : () => null;
    return usageLog.queryDaily(args).map((r) => ({ ...r, cost: costOf(r) }));
  });
  /** 展示口径判定（models.dev 为模型唯一权威）：名录内 / image 型（按张计价）/ 可计价的模型
   *  才进展示位与筛选选项；伪 id（<synthetic>）与未收录 id（拼写错误/已下架，如误配期的
   *  gpt-image-1.5）剔除。pricing 缺失或无 namesSnapshot（旧版/测试桩）时不过滤。 */
  function displayModelFilter(pricing) {
    const names = pricing?.namesSnapshot?.();
    // 空名录（启动拉取失败且无缓存）同样不过滤：2026-10-30 事故 —— 空对象 truthy
    // 穿过 !names 守卫，几乎全部模型被判「未收录」从展示位剔除，只剩 config 覆盖定价的一个
    if (!names || !Object.keys(names).length) return () => true;
    return (m) => m == null || (!isPseudoModelId(m) && (names[m] != null || pricing.typeFor?.(m) === 'image' || !!pricing.costFor(m, m)));
  }
  function topologyActivityOf(days = 3, nowMs = Date.now()) {
    const to = localDay(nowMs);
    const from = addLocalDays(to, -(days - 1));
    if (!usageLog?.queryDaily) return { windowDays: days, from, to, edges: [], modelsByProvider: {} };
    const cover = defaultDailyWindow(nowMs);
    const rows = dailyRowsOf({ from: cover.from, to: cover.to, kind: null, client: null, provider: null, model: null, device: null });
    return buildTopologyActivity(rows, { windowDays: days, from, to, modelOk: displayModelFilter(pricing) });
  }
  const keysCache = ttlCache(1);
  let cachedKeysCatalog = catalog.providers;
  let keysCatalogGen = 0;
  const devicesCache = ttlCache(1);
  return async function monitorRoute(req, res, url, path) {
    if (path === '/internal/usage/observed' || path === '/internal/usage/codex') {
      if (req.method !== 'POST') return sendJson(res,405,{error:'method not allowed'});
      if (!isInternalRequest(req)) return sendJson(res,403,{error:'internal only'});
      const receiver = config.observedUsage ?? config.codexUsage;
      if (!receiver?.enabled || !usageLog) return sendJson(res,404,{error:'订阅用量接收未启用'});
      const auth = collectorAuth(req, receiver);
      if (!auth.ok) return sendJson(res,401,{error:'unauthorized'});
      const boundDevice = auth.device;
      if (!req.headers['content-type']?.startsWith('application/json')) return sendJson(res,415,{error:'expected application/json'});
      // 批次仍使用各来源的旧格式；/internal/usage/codex 固定 source=codex。
      let rows;
      try {
        const body = JSON.parse(await readBody(req,512*1024));
        const source = sourceById(path === '/internal/usage/codex' ? 'codex' : body?.source);
        if (!source) return sendJson(res,400,{error:'unknown_source'});
        const device = boundDevice ?? body?.device ?? 'mac';
        if (typeof device !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(device)) throw new Error('device');
        rows = source.validateBatch(body, { now: Date.now(), device }).map((row) => ({ ...row, device }));
        if (rows.some((row) => validateSchema(observedSchema, row).length)) throw new Error('schema');
      } catch { return sendJson(res,400,{error:'无效的用量批次'}); }
      try { const imported = usageLog.importSubscription(rows); return sendJson(res,200,{accepted:rows.length,imported}); }
      catch { return sendJson(res,503,{error:'用量持久化失败，请稍后重试'}); }
    }
    // 订阅额度快照（采集器跑官方 CLI 取得；目前只有 antigravity → gemini 监控位）：纯展示，
    // 只存最新一份，不进 QuotaProbe / 路由 / 激活
    if (path === '/internal/usage/quota') {
      if (req.method !== 'POST') return sendJson(res,405,{error:'method not allowed'});
      if (!isInternalRequest(req)) return sendJson(res,403,{error:'internal only'});
      const receiver = config.observedUsage ?? config.codexUsage;
      if (!receiver?.enabled || !ctx.observedQuota) return sendJson(res,404,{error:'订阅额度接收未启用'});
      const auth = collectorAuth(req, receiver);
      if (!auth.ok) return sendJson(res,401,{error:'unauthorized'});
      if (!req.headers['content-type']?.startsWith('application/json')) return sendJson(res,415,{error:'expected application/json'});
      let snap, device, source;
      try {
        const body = JSON.parse(await readBody(req,64*1024));
        // 额度推送源分发：驱动 observed.js 声明 supportsQuotaPush + quotaHooks
        // （今天只有 antigravity；其他 source 一律 unknown_source）
        source = sourceById(body?.source);
        if (!source?.supportsQuotaPush || !source?.quotaHooks?.validateQuota) return sendJson(res,400,{error:'unknown_source'});
        device = auth.device ?? body?.device ?? 'mac';
        if (typeof device !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(device)) throw new Error('device');
        snap = source.quotaHooks.validateQuota(body, Date.now());
      } catch { return sendJson(res,400,{error:'无效的额度快照'}); }
      const stored = ctx.observedQuota.set(source.quotaHooks.wireProviderId, snap, device);
      return sendJson(res,200,{ok:true,stored});
    }
    // MG27 设备心跳：设备 token（绑定设备名）/ 入网 key（待注册）/ 旧 apiKeyRef（不绑定）；只写 presence。
    // ack 附带 quotaRequests（面板按需采集指令）：只给有额度同步凭据的心跳（设备 key 或共享
    // apiKey；入网 key 不给），且已知推送设备时只给目标设备 —— 非目标设备不消费请求，避免被
    // 没装采集器的设备「吞」掉后干等到超时（MG61 复审）。
    if (path === '/internal/devices/heartbeat') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
      if (!isInternalRequest(req)) return sendJson(res, 403, { error: 'internal only' });
      const receiver = config.observedUsage ?? config.codexUsage;
      if (!receiver?.enabled || !usageLog) return sendJson(res, 404, { error: '设备心跳接收未启用' });
      let boundDevice = req.mgEnroll ? null : (req.mgDevice ?? null);
      let canSyncUsage = req.mgAuthorized === true && !req.mgEnroll; // token 模式：采集器设备 key / 共享 apiKey
      if (req.mgAuthorized !== true && req.mgDevice === undefined && !req.mgEnroll) {
        // legacy（IP 信任）模式：auth 未预先判定，按 key 匹配
        const actual = extractKey(req);
        const digest = v => createHash('sha256').update(v).digest();
        const matches = (ref) => { const expected = resolveRef(ref); return expected && actual && timingSafeEqual(digest(expected), digest(actual)); };
        const device = receiver.devices?.find((entry) => matches(entry.keyRef));
        const matchedApiKey = !device && matches(receiver.apiKeyRef);
        if (!device && !matchedApiKey && !matches(receiver.enrollKeyRef)) return sendJson(res, 401, { error: 'unauthorized' });
        boundDevice = device?.name ?? null;
        canSyncUsage = Boolean(device) || matchedApiKey; // 入网 key 只能注册，不触发采集
      }
      if (!req.headers['content-type']?.startsWith('application/json')) return sendJson(res, 415, { error: 'expected application/json' });
      let beat;
      try { beat = normalizeHeartbeat(JSON.parse(await readBody(req, 64 * 1024))); }
      catch { return sendJson(res, 400, { error: '无效的心跳' }); }
      const { uuid, ...payload } = beat;
      let saved;
      try { saved = usageLog.upsertPresence({ uuid, device: boundDevice, payload }); }
      catch { return sendJson(res, 503, { error: '心跳持久化失败，请稍后重试' }); }
      if (saved?.ok === false) return sendJson(res, saved.reason === 'uuid_bound' ? 409 : 429, { error: saved.reason === 'uuid_bound' ? '该硬件 UUID 已绑定其他设备' : '待注册设备过多' });
      // 面板按需采集指令：能同步额度的心跳才下发，且定向到推送该快照的设备（未知设备名 =
      // legacy 共享 key 场景，保持旧行为允许下发）；claim 后等新快照或 TTL，不会重复消费
      let quotaRequests = [];
      if (canSyncUsage && ctx.observedQuota?.takeRequests) {
        quotaRequests = ctx.observedQuota.takeRequests({
          now: Date.now(),
          filter: (id) => {
            const target = ctx.observedQuota.sourceDevice?.(id) ?? null;
            return !target || target === boundDevice || boundDevice === null;
          },
        });
      }
      return sendJson(res, 200, { ok: true, device: boundDevice, enrolled: boundDevice !== null, ...(quotaRequests.length ? { quotaRequests } : {}) });
    }
    // 看板设备页：注册设备 ⨝ 在场（不含 UUID 与本机路径）
    if (path === '/internal/devices' && req.method === 'GET') {
      if (!isInternalRequest(req)) return sendJson(res, 403, { error: 'forbidden: internal only' });
      // detail 只由 admin 路由（admin key 已校验）打标；看板会话 / 免登录读取永远是精简视图
      return sendJson(res, 200, deviceSnapshot(req.mgDeviceDetail === true), { 'cache-control': 'no-store' });
    }
    if (path === '/internal/keys' && req.method === 'GET') {
      if (!isInternalRequest(req)) return sendJson(res, 403, { error: 'forbidden: internal only' });
      // 缓存键：目录引用（Inbox 落地/重载换新对象）+ Agent 映射加载时刻 + 本地日期 + 定价版本；变化即失效
      const nowMs = Date.now();
      const keysKey = `${catalog.providers === cachedKeysCatalog ? keysCatalogGen : ++keysCatalogGen}|${agentSnap().source?.loadedAt ?? ''}|${localDay(nowMs)}|${pricing?.fetchedAt ?? ''}`;
      cachedKeysCatalog = catalog.providers;
      return sendCachedJson(res, keysCache(keysKey, () => ({ body: JSON.stringify(keysResponse(nowMs)) })));
    }
    // 旧实现走 queryClients（90 天明细全表 GROUP BY + 窗口趋势），这里只需今日用量与最近使用时间（P0-2）
    function keysResponse(nowMs) {
      const clients = groupCodexClients(usageLog?.clientsToday?.() ?? []);
      const byClient = new Map(clients.map((c) => [c.client, c]));
      const apps = new Set(keyApps());
      const { agents, devices = [], source } = agentSnap();
      const agentOf = new Map(agents.map((a) => [a.app, a]));
      const deviceOf = new Map(devices.map((d) => [d.id, d]));
      // agent × 设备 key 的今日用量：served 记录按 key.device 归属（MG26），从日聚合按 client+device 取
      const today = localDay(nowMs);
      // 带设备的 key：最近使用按 app × device 取（同 app 多设备各一把 key，不能共用 app 级时间）
      const lastByDevice = new Map(keyStates.some((k) => k.device)
        ? (usageLog?.lastServedByClientDevice?.() ?? []).map((r) => [`${r.client}@${r.device}`, r.lastSeen]) : []);
      const perDevice = new Map();
      if (keyStates.some((k) => k.device)) {
        for (const r of usageLog?.queryDaily({ from: today, to: today, kind: 'served' }) ?? []) {
          const id = `${r.client}@${r.device}`;
          const t = perDevice.get(id) ?? { requests: 0, tokens: 0 };
          t.requests += r.requests;
          t.tokens += r.usage.input + r.usage.output + r.usage.cacheRead + r.usage.cacheWrite;
          perDevice.set(id, t);
        }
      }
      return {
        agents,
        devices,
        agentSource: source,
        topology: {
          appGroups: (config.topology?.appGroups ?? []).map(({ id, label, icon, apps }) => ({ id, label, ...(icon === undefined ? {} : { icon }), apps })),
          collectors: (config.topology?.collectors ?? []).map(({ id, label }) => ({ id, label })),
          directConnections: (config.topology?.directConnections ?? []).map(({ app, device, providerId, collectorId }) => ({ app, device, providerId, ...(collectorId === undefined ? {} : { collectorId }) })),
        },
        topologyActivity: topologyActivityOf(3, nowMs),
        keys: keyStates.map((k) => ({
          ...k, agent: agentOf.get(k.app) ?? null,
          deviceInfo: k.device ? (deviceOf.get(k.device) ?? { id: k.device, label: k.device, platform: null }) : null,
          lastSeen: k.device ? (lastByDevice.get(`${k.app}@${k.device}`) ?? null) : (byClient.get(k.app)?.lastSeen ?? null),
          today: k.device ? (perDevice.get(`${k.app}@${k.device}`) ?? { requests: 0, tokens: 0 }) : (byClient.get(k.app)?.today ?? { requests: 0, tokens: 0 }),
        })),
        extraClients: clients.filter((c) => !apps.has(c.client)).map((c) => ({
          client: c.client, lastSeen: c.lastSeen, today: c.today,
        })),
      };
    }
    if (path === '/internal/usage/topology-activity' && req.method === 'GET') {
      if (!isInternalRequest(req)) return sendJson(res, 403, { error: 'forbidden: internal only' });
      const daysParam = url.searchParams.get('days');
      const days = daysParam === null ? 3 : TOPOLOGY_ACTIVITY_DAYS.find((value) => String(value) === daysParam);
      if (days === undefined) return sendJson(res, 400, { error: 'days 仅支持 1/3/7' });
      return sendJson(res, 200, topologyActivityOf(days), { 'cache-control': 'no-store' });
    }
    // 日聚合（长期保留）：from/to 本地日期 YYYY-MM-DD（缺省最近 370 天，含今天）；
    // 维度筛选 kind/client/provider/model/device；每行附按当前定价折算的 cost（未知定价 null）。
    // 可选 groupBy=day,kind,client,provider,model,device（逗号分隔子集，未知值 400）：按所选维度
    // 合并原始日聚合行——records/requests/usage 相加；cost 先按行折算再只累加已知定价部分，
    // 未知行的 records 计入 costUnknownRecords。返回行只含所选维度字段（字段名与 groupBy 值
    // 同名，provider 即行的 providerId）+ records/requests/usage/tokens/cost/costUnknownRecords，
    // tokens = input+output+cacheRead+cacheWrite；按 day（如有）升序，其次 tokens 降序。
    // 不给 groupBy → 原始行原样返回（向后兼容）。
    if (path === '/internal/usage/daily' && req.method === 'GET') {
      if (!isInternalRequest(req)) return sendJson(res, 403, { error: 'forbidden: internal only' });
      if (!usageLog?.queryDaily) return sendJson(res, 200, { enabled: false });
      const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v ?? '') ? v : null);
      const defaults = defaultDailyWindow();
      const to = day(url.searchParams.get('to')) ?? defaults.to;
      const from = day(url.searchParams.get('from')) ?? defaults.from;
      if (from > to) return sendJson(res, 400, { error: 'from 晚于 to' });
      const p = (k) => url.searchParams.get(k) || null;
      const rows = dailyRowsOf({ from, to, kind: p('kind'), client: p('client'), provider: providerScope(p('provider')), model: p('model'), device: p('device') });
      const costOf = (r) => r.cost; // 行级 cost 已在共享读取时折算（dailyRowsOf）
      // 展示口径：未收录 id（如误配期的 gpt-image-1.5）与伪 id 不进任何展示位；
      // 可计价或 image 型（按张计价）保留；真异常仍由 /internal/usage 的 pricingMissing 上报。
      const modelOk = displayModelFilter(pricing);
      const shown = rows.filter((r) => modelOk(r.model)); // 注意：谓词接模型 id，不是整行
      const groupByRaw = url.searchParams.get('groupBy');
      if (groupByRaw !== null) {
        const dims = [...new Set(groupByRaw.split(','))];
        if (dims.some((d) => !GROUP_DIMS[d])) return sendJson(res, 400, { error: '未知的 groupBy 维度' });
        const merged = mergeDailyBy(shown, dims, costOf);
        // 模型维度：零 token 行（纯失败请求，如误配期 gpt-image-1.5 的两次 403）不进用量展示
        const rowsOut = dims.includes('model') ? merged.filter((r) => (r.tokens ?? 0) > 0) : merged;
        return sendJson(res, 200, { from, to, rows: rowsOut }, { 'cache-control': 'no-store' });
      }
      return sendJson(res, 200, { from, to, rows: shown.map((r) => ({ ...r })) }, { 'cache-control': 'no-store' });
    }
    // Activity（热力图与统计卡）：与 daily 相同的日期窗口默认与维度筛选。响应：
    //   { from, to, days:[{ day, tokens, cost, requests, records }], stats }
    // days 只含有记录（records>0）的日期、升序；stats = { activeDays（tokens>0 天数）,
    //   currentStreak（从 to 往回数，to 当天还没用量时从前一天起算——今天尚未开始不算中断）,
    //   longestStreak, peakDay:{day,tokens}|null, totalTokens, totalCost }；连续天数按本地
    // 日历日计算、以 tokens>0 为活跃；cost 只累加已知定价部分。
    if (path === '/internal/usage/activity' && req.method === 'GET') {
      if (!isInternalRequest(req)) return sendJson(res, 403, { error: 'forbidden: internal only' });
      if (!usageLog?.queryDaily) return sendJson(res, 200, { enabled: false });
      const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v ?? '') ? v : null);
      const nowMs = Date.now();
      const to = day(url.searchParams.get('to')) ?? localDay(nowMs);
      const from = day(url.searchParams.get('from')) ?? localDay(nowMs - 369 * 24 * 60 * 60 * 1000);
      if (from > to) return sendJson(res, 400, { error: 'from 晚于 to' });
      const p = (k) => url.searchParams.get(k) || null;
      const rows = dailyRowsOf({ from, to, kind: p('kind'), client: p('client'), provider: providerScope(p('provider')), model: p('model'), device: p('device') });
      return sendJson(res, 200, activityResponse(from, to, rows, (r) => r.cost), { 'cache-control': 'no-store' });
    }
    // 设备状态条：每采集设备最近一条数据的时间 + 近 7 天记录数（store.queryDevices）。
    // 响应：{ devices: [{ device, kind, lastSeen, records7d }] }，按 lastSeen 降序。
    if (path === '/internal/usage/devices' && req.method === 'GET') {
      if (!isInternalRequest(req)) return sendJson(res, 403, { error: 'forbidden: internal only' });
      if (!usageLog?.queryDevices) return sendJson(res, 200, { enabled: false });
      return sendCachedJson(res, devicesCache('devices', () => ({ body: JSON.stringify({ devices: usageLog.queryDevices() }) })));
    }
    if (path === '/internal/usage') {
      if (!isInternalRequest(req)) return sendJson(res, 403, { error: 'forbidden: internal only' });
      if (!usageLog) return sendJson(res, 200, { enabled: false });
      const provider = url.searchParams.get('provider') || null;
      const providers = providerScope(provider);
      const model = url.searchParams.get('model') || null;
      const client = url.searchParams.get('client') || null;
      // kind 白名单：served（经网关）/ observed（订阅旁观导入）；其余值 = 全部
      const kind = ['served', 'observed'].includes(url.searchParams.get('kind')) ? url.searchParams.get('kind') : null;
      // status 白名单：仅 'abort'（客户端中断明细筛选），其余值忽略
      const status = url.searchParams.get('status') === 'abort' ? 'abort' : null;
      const range = url.searchParams.get('range') ?? 'today';
      const logLimitRaw = Number(url.searchParams.get('logLimit'));
      const logLimit = LOG_LIMITS.includes(logLimitRaw) ? logLimitRaw : 50;
      const { from, to, unit } = rangeToWindow(range);
      if (cachedCatalog !== catalog.providers) { usageCache.clear(); cachedCatalog = catalog.providers; }
      // includeClients=0：调用方不读 clients（概览「今日网关」、日志页），跳过 queryClients（P0-2）；
      // 此时 filters.clients 只含配置声明的 app（这两处都不渲染来源下拉）
      const includeClients = url.searchParams.get('includeClients') !== '0';
      const cacheKey = JSON.stringify([pricing?.fetchedAt,provider,model,client,kind,status,range,logLimit,includeClients,new Date(from).toDateString()]);
      const cached = usageCache.get(cacheKey);
      if (cacheTtlMs && cached && cached.until > Date.now()) return sendUsageJson(res, cached);
      const priceOf = pricing ? (r) => pricing.costOf(r.usage, r.model, r.upstreamModel) : () => null;
      const data = usageLog.query({ provider: providers, model, client, kind, status, from, to, unit, logLimit, priceOf });
      // 来源分布：每调用方当日/累计汇总 + 窗口趋势桶（旧 UsageLog 无此方法 → null，页面降级隐藏）
      const clients = includeClients && typeof usageLog.queryClients === 'function'
        ? usageLog.queryClients({ provider: providers, model, from, to, unit }) : null;
      // 无效名称过滤（models.dev 为名称/属性唯一权威）：①尖括号伪 id（如
      // <synthetic>，Claude Code 合成消息透传）一律剔除；②models.dev 已收录但
      // type:image（按张计价，无 token 价格）不算「缺定价」。两者之外的未收录
      // id（拼写错误/已下架/目录漂移）仍保留上报 —— 那才是真异常。
      const pricingMissing = pricing
        ? [...new Set(data.models)]
            .filter((m) => !isPseudoModelId(m))
            .filter((m) => pricing.typeFor?.(m) !== 'image')
            .filter((m) => !pricing.costFor(m, m))
        : [];
      // ── 联动筛选 ──
      // ① kind 选定 → 渠道下拉只列窗口内该 kind 有记录的渠道（订阅直连 → OpenAI/Claude；
      // 窗口无记录时回退全量，避免下拉被清空）；OpenAI（codex）按归并口径含 codex-local。
      // ② provider 选定 → 模型下拉只列该渠道模型（目录模型 ∪ 窗口实际出现）。
      const dailyRows = typeof usageLog.queryDaily === 'function'
        ? dailyRowsOf({ from: localDay(Date.now() - 29 * 864e5), to: localDay(Date.now()), kind }) : [];
      // 有真实用量的模型（近 30 天，tokens>0）：失败/零 token 请求的模型（如误配期
      // gpt-image-1.5 的两次 403）不进模型下拉；窗口无任何用量时回退全量
      const hasTok = (u) => u && (u.input || u.output || u.cacheRead || u.cacheWrite);
      const usedModels = dailyRows.some((r) => hasTok(r.usage))
        ? new Set(dailyRows.filter((r) => hasTok(r.usage)).map((r) => r.upstreamModel ?? r.model)) : null;
      const modelsAll = new Set(
        data.models
          .filter(displayModelFilter(pricing)) // 未收录 id 不进选项
          .filter((m) => !usedModels || usedModels.has(m)), // 纯失败请求的模型也不进选项
      );
      // 模型筛选下拉：路由目录 + 展示位（claude 监控位模型有直连用量记录；dashscope
      // 向量请求按 providerId=dashscope 落账，筛选器同源展示）
      for (const p of displayCatalog().providers) for (const m of p.models) modelsAll.add(m);
      const provModels = new Map(); // providerId -> Set(model)：窗口内该 kind 出现过的模型
      for (const r of dailyRows) {
        if (!r.providerId || !r.records) continue;
        if (!provModels.has(r.providerId)) provModels.set(r.providerId, new Set());
        if (r.model && (!usedModels || usedModels.has(r.model))) provModels.get(r.providerId).add(r.model);
      }
      const catList = displayCatalog().providers;
      // 渠道下拉不列 codex-local 伪渠道：选「OpenAI」即按归并口径（codex + codex-local）统计；
      // 要隔离本地会话用「来源」筛选（codex-local-app 等）。
      let providerOptions = catList.map((p) => ({ id: p.id, name: providerDisplayName(p) }));
      if (kind && provModels.size) {
        // kind 限定：渠道仅需窗口内有该 kind 记录（OpenAI 按归并口径 codex ∨ codex-local 判定，
        // 与 providerScope 同源：驱动 observed.providerScopeAliases）
        providerOptions = providerOptions.filter((o) => {
          const scope = providerScope(o.id);
          return Array.isArray(scope) ? scope.some((pid) => provModels.has(pid)) : provModels.has(scope);
        });
      }
      let modelOptions = [...modelsAll].filter(displayModelFilter(pricing)); // 目录声明的未收录 id 同样不进选项
      if (provider && provModels.size) {
        const rawScope = providerScope(provider);
        const scope = Array.isArray(rawScope) ? rawScope : [rawScope];
        const set = new Set();
        for (const pid of scope) {
          for (const m of provModels.get(pid) ?? []) set.add(m);
          const cat = catList.find((p) => p.id === pid);
          if (cat) for (const m of cat.models) set.add(m);
        }
        modelOptions = [...set].filter(displayModelFilter(pricing));
      }
      // 来源(client) 下拉：配置声明的 app ∪ 观测到的来源；历史无 client 行 → 哨兵选项。
      // 用 totalAll（全保留期）而非窗口 total，保证切换时间筛选时下拉项稳定
      const observed = (clients ?? [])
        .filter((c) => c.totalAll?.requests > 0 || c.totalAll?.usageOnly)
        .map((c) => (c.client ? normalizeClient(c.client) : UNMARKED_CLIENT));
      const clientOptions = [...new Set([...keyApps(), ...observed])].sort();
      const response = {
        range, unit, from: from.toISOString(), to: to.toISOString(),
        filters: {
          providers: providerOptions,
        models: modelOptions.map((m) => ({ id: m, name: pricing?.nameFor?.(m) ?? m })),
          clients: clientOptions,
        },
        clients: !isCodexClient(client) ? groupCodexClients(clients) : clients,
        pricingMissing,
        pricingFetchedAt: pricing?.fetchedAt ?? null,
        // 全局模型标准展示名（models.dev name）：前端所有展示位单点取用，避免各处自行拼装
        modelNames: pricing?.namesSnapshot?.() ?? null, // 测试桩/旧版可能不带 namesSnapshot
        // 全局模型类型（models.dev info.type）：明细行展示层量纲判定（image=按张计价，token 列收敛为张数）
        modelTypes: pricing?.typesSnapshot?.() ?? null, // 同上：测试桩/旧版可能不带 typesSnapshot
        agents: agentSnap().agents,
        devices: agentSnap().devices ?? [],
        ...data,
      };
      const entry = { body: JSON.stringify(response) };
      // Bounded serialized snapshots: at most 16 × 512 KiB, no retained object graph
      // （logLimit=200 的日志页响应约 110 KiB，旧 128 KiB 上限下常被跳过）。
      if (cacheTtlMs && Buffer.byteLength(entry.body) <= 512*1024) {
        usageCache.delete(cacheKey);
        if (usageCache.size >= 16) usageCache.delete(usageCache.keys().next().value);
        usageCache.set(cacheKey, Object.assign(entry, { until: Date.now() + cacheTtlMs }));
      }
      return sendUsageJson(res, entry);
    }
    return NOT_HANDLED;
  };
}

/** /internal/usage/daily?groupBy=：按所选维度合并日聚合行（cost 先按行折算，只累加已知部分）。 */
function mergeDailyBy(rows, dims, costOf) {
  const groups = new Map(); // 维度值 JSON → 合并行
  for (const r of rows) {
    const key = JSON.stringify(dims.map((d) => r[GROUP_DIMS[d]]));
    let g = groups.get(key);
    if (!g) {
      g = {
        ...Object.fromEntries(dims.map((d) => [d, r[GROUP_DIMS[d]]])),
        records: 0, requests: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        cost: 0, costUnknownRecords: 0,
      };
      groups.set(key, g);
    }
    g.records += r.records;
    g.requests += r.requests;
    g.usage.input += r.usage.input;
    g.usage.output += r.usage.output;
    g.usage.cacheRead += r.usage.cacheRead;
    g.usage.cacheWrite += r.usage.cacheWrite;
    const c = costOf(r);
    if (typeof c === 'number') g.cost += c;
    else g.costUnknownRecords += r.records; // 未知定价行的 records 数
  }
  const byDay = dims.includes('day') ? (a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0) : () => 0;
  return [...groups.values()]
    .map((g) => ({
      ...g,
      tokens: g.usage.input + g.usage.output + g.usage.cacheRead + g.usage.cacheWrite,
      cost: round6(g.cost),
    }))
    .sort((a, b) => byDay(a, b) || b.tokens - a.tokens);
}

/** /internal/usage/activity 响应：按日合并 + activeDays / 连续天数（本地日历日，tokens>0 为活跃）/ 峰值日。 */
function activityResponse(from, to, rows, costOf) {
  const byDay = new Map();
  for (const r of rows) {
    let d = byDay.get(r.day);
    if (!d) { d = { day: r.day, tokens: 0, cost: 0, requests: 0, records: 0 }; byDay.set(r.day, d); }
    d.tokens += r.usage.input + r.usage.output + r.usage.cacheRead + r.usage.cacheWrite;
    d.requests += r.requests;
    d.records += r.records;
    const c = costOf(r);
    if (typeof c === 'number') d.cost += c;
  }
  const days = [...byDay.values()]
    .filter((d) => d.records > 0)
    .sort((a, b) => (a.day < b.day ? -1 : 1))
    .map((d) => ({ ...d, cost: round6(d.cost) }));
  const active = days.filter((d) => d.tokens > 0);
  const activeSet = new Set(active.map((d) => d.day));
  let longest = 0, run = 0, prev = null;
  for (const d of active) {
    run = prev !== null && addLocalDays(prev, 1) === d.day ? run + 1 : 1;
    if (run > longest) longest = run;
    prev = d.day;
  }
  // 从 to 往回数；to 当天还没用量 → 从前一天开始（今天尚未开始不算中断）
  let cursor = activeSet.has(to) ? to : addLocalDays(to, -1);
  let current = 0;
  while (activeSet.has(cursor)) { current++; cursor = addLocalDays(cursor, -1); }
  const peak = active.reduce((best, d) => (!best || d.tokens > best.tokens ? d : best), null);
  return {
    from, to, days,
    stats: {
      activeDays: active.length,
      currentStreak: current,
      longestStreak: longest,
      peakDay: peak ? { day: peak.day, tokens: peak.tokens } : null,
      totalTokens: days.reduce((a, d) => a + d.tokens, 0),
      totalCost: round6(days.reduce((a, d) => a + d.cost, 0)),
    },
  };
}

function groupCodexClients(clients) {
  if (!clients) return clients;
  const local = clients.filter(c => isCodexClient(c.client));
  if (!local.length) return clients;
  const group = structuredClone(local[0]); group.client = 'codex-local';
  for (const c of local.slice(1)) {
    if (c.lastSeen && (!group.lastSeen || Date.parse(c.lastSeen) > Date.parse(group.lastSeen))) group.lastSeen = c.lastSeen;
    for (const key of ['today','total','totalAll']) { if (!group[key] || !c[key]) continue; group[key].tokens += c[key].tokens; group[key].requests += c[key].requests; }
    for (let i = 0; i < (group.buckets?.length ?? 0); i++) { group.buckets[i].tokens += c.buckets[i]?.tokens ?? 0; group.buckets[i].requests += c.buckets[i]?.requests ?? 0; }
  }
  return [...clients.filter(c => !isCodexClient(c.client)),group];
}

/** 已序列化的看板 JSON（缓存命中与新算同一出口）。entry = { body, gz? }：gzip 结果记在缓存条目上只压一次。 */
function sendCachedJson(res, entry) {
  return sendBody(res, 200, { 'content-type': 'application/json', 'cache-control': 'no-store' }, entry.body, entry);
}

function sendUsageJson(res, entry) {
  return sendCachedJson(res, entry);
}
