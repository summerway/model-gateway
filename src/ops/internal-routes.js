// internal-routes.js — ops 层内部端点：/internal/dashboard、quota、events、providers、
// activator（含委托执行器 claim/result）、inbox。

import { NOT_HANDLED, isInternalRequest, readBody, sendJson } from '../http.js';
import { buildDashboardData, dashboardError } from './dashboard-data.js';

/**
 * @param {object} ctx — { deps, displayCatalog, events, quotaStore, registry, lastSuccess, breaker,
 *   pricing, activatorStore, modelGuardStore, forecastStore, observedQuota, observedModels }
 */
export function createOpsRoutes(ctx) {
  const { deps, displayCatalog, events, quotaStore, registry, lastSuccess, breaker, pricing,
    activatorStore, modelGuardStore, forecastStore, observedQuota, observedModels } = ctx;
  return async function opsRoute(req, res, url, path) {
    if (path === '/internal/inbox' || path === '/internal/inbox/preview' || path === '/internal/inbox/apply' || path === '/internal/inbox/rollback' || path === '/internal/inbox/read') {
      if (!isInternalRequest(req)) return sendJson(res,403,{error:'forbidden: internal only'});
      const inbox = deps.inboxStore;
      if (!inbox || inbox.loadError) return sendJson(res,503,{error:'收件箱状态暂不可用，请检查持久化文件'});
      if (path === '/internal/inbox' && req.method === 'GET') {
        const snap = inbox.snapshot(url.searchParams.has('summary'));
        // 页面渠道展示（图标+名称）需要渠道类型与展示名；summary 供导航角标，不附带
        if (!url.searchParams.has('summary')) {
          snap.providers = {};
          for (const p of deps.catalog?.providers ?? []) snap.providers[p.id] = { type: p.type, name: p.displayName || p.id };
        }
        return sendJson(res,200,snap,{ 'cache-control':'no-store' });
      }
      if (req.method !== 'POST' || path === '/internal/inbox') return sendJson(res,405,{error:'method not allowed'});
      let origin; try { origin = new URL(req.headers.origin); } catch {}
      if (!origin || !['http:','https:'].includes(origin.protocol) || origin.host !== req.headers.host || req.headers['sec-fetch-site'] === 'cross-site' || req.headers['x-inbox-csrf'] !== inbox.csrf) return sendJson(res,403,{error:'页面会话已失效，请刷新页面后重试'});
      if (!req.headers['content-type']?.startsWith('application/json')) return sendJson(res,415,{error:'expected application/json'});
      try {
        const body = JSON.parse(await readBody(req,8192));
        if (path.endsWith('/preview')) return sendJson(res,200,inbox.preview(body.id,body.action));
        if (path.endsWith('/rollback')) return sendJson(res,200,await inbox.rollback());
        if (path.endsWith('/read')) { await inbox.serial(() => { const item = inbox.items.find(i => i.id === body.id); if (item) { item.read = true; inbox.save(); } }); return sendJson(res,200,{ok:true}); }
        return sendJson(res,200,await inbox.apply(body.token));
      } catch (err) { return sendJson(res,err.status ?? 400,{error:err.status ? err.message : '操作失败，请刷新后重试'}); }
    }

    // MG61 Gemini 卡「按需采集」：置位请求 → 随下一轮设备心跳 ack 下发给采集器（≤心跳周期）→
    // 采集器绕过常规间隔立即跑官方 CLI 并推送（新快照 set 成功即兑现）。与 inbox 同防护：
    // internal only + 同源 + CSRF（collector/enroll 凭据在 auth 层即拒，无会话进不来）。
    if (path === '/internal/usage/quota/request') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
      if (!isInternalRequest(req)) return sendJson(res, 403, { error: 'forbidden: internal only' });
      if (!observedQuota?.request) return sendJson(res, 404, { error: '订阅额度接收未启用' });
      const inbox = deps.inboxStore;
      if (!inbox || inbox.loadError) return sendJson(res, 503, { error: '收件箱状态暂不可用，请检查持久化文件' });
      let origin; try { origin = new URL(req.headers.origin); } catch {}
      if (!origin || !['http:','https:'].includes(origin.protocol) || origin.host !== req.headers.host || req.headers['sec-fetch-site'] === 'cross-site' || req.headers['x-inbox-csrf'] !== inbox.csrf) return sendJson(res, 403, { error: '页面会话已失效，请刷新页面后重试' });
      if (!req.headers['content-type']?.startsWith('application/json')) return sendJson(res, 415, { error: 'expected application/json' });
      try { JSON.parse(await readBody(req, 4096)); } catch { return sendJson(res, 400, { error: '无效的请求体' }); }
      return sendJson(res, 200, { ok: true, requestedAt: observedQuota.request('gemini', { now: Date.now() }) });
    }

    if (path === '/internal/dashboard') {
      if (!isInternalRequest(req)) return sendJson(res, 403, { error: 'forbidden: internal only' });
      // ?force=<providerId|all> — 强制向上游探测（绕过 cacheTtl），再返回数据。
      // 这是卡片/全局刷新按钮的「真刷新」路径；无 force 时只读缓存。
      const force = url.searchParams.get('force');
      const refreshErrors = [];
      if (url.searchParams.has('force')) {
        // known = 展示层全集（含 claude 监控位与 dashscope 向量展示位）；dashscope
        // 不在 probeIds → 单卡 force 会如实报「不支持用量探测」（前端不渲染其刷新按钮）
        const known = new Set(displayCatalog().providers.map((p) => p.id));
        if (!force || (force !== 'all' && !known.has(force))) {
          return sendJson(res, 400, { error: 'unknown provider' });
        }
        const probeIds = quotaStore.probeIds?.() ?? [];
        const ids = force === 'all' ? probeIds : [force];
        if (force !== 'all' && !probeIds.includes(force)) {
          refreshErrors.push({ providerId: force, error: '该渠道不支持用量探测' });
        } else {
          await Promise.all(ids.map(async (id) => {
            try {
              const result = await quotaStore.refresh(id);
              // QuotaProbe.refresh returns null on failure and a raw result on
              // success; its cached snapshot may still be ok:true but stale.
              if (!result?.ok) throw new Error(quotaStore.snapshot()?.[id]?.lastError ?? '探测失败');
            } catch (err) {
              refreshErrors.push({ providerId: id, error: err.message ?? '探测失败' });
            }
          }));
          // codex 卡片刷新顺带拉一次重置预测（非额度探测，低频缓存；失败不拦卡片）
          if (forecastStore && (force === 'all' || force === 'codex')) {
            await forecastStore.refresh?.({ force: true }).catch?.(() => {});
          }
        }
      }
      // windowStats（MG80）：5h 窗口激活/重置统计由 deps.usageLog（monitor 层 UsageLog）注入 ——
      // ops 不 import monitor，分层静态隔离保持；未接线（无 queryWindowStats）→ null
      return sendJson(res, 200, { ...buildDashboardData({ catalog: displayCatalog(), events, quotaStore, registry, lastSuccess, breaker, eventsLimit: Number(url.searchParams.get('eventsLimit')), pricing, activator: activatorStore, modelGuard: modelGuardStore, forecast: forecastStore, observedQuota, observedModels, windowStats: deps.usageLog?.queryWindowStats ? deps.usageLog.queryWindowStats() : null }), refreshErrors: refreshErrors.map(e => ({ ...e, error: dashboardError(e.error) })) });
    }
    if (path === '/internal/quota') {
      if (!isInternalRequest(req)) return sendJson(res, 403, { error: 'forbidden: internal only' });
      return sendJson(res, 200, quotaStore.snapshot());
    }
    if (path === '/internal/events') {
      if (!isInternalRequest(req)) return sendJson(res, 403, { error: 'forbidden: internal only' });
      const type = url.searchParams.get('type') ?? undefined;
      const limit = Number(url.searchParams.get('limit') ?? 200);
      return sendJson(res, 200, { events: events.list({ type, limit }) });
    }
    if (path === '/internal/providers') {
      if (!isInternalRequest(req)) return sendJson(res, 403, { error: 'forbidden: internal only' });
      return sendJson(res, 200, { providers: registry.snapshot() });
    }
    if (path === '/internal/activator') {
      if (!isInternalRequest(req)) return sendJson(res, 403, { error: 'forbidden: internal only' });
      return sendJson(res, 200, activatorStore.snapshot());
    }
    const actMatch = /^\/internal\/activator\/([a-zA-Z0-9._-]+)\/(claim|result)$/.exec(path);
    if (actMatch) {
      if (!isInternalRequest(req)) return sendJson(res, 403, { error: 'forbidden: internal only' });
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
      const [, providerId, action] = actMatch;
      const authCtx = { authRole: req.mgAuthRole ?? 'admin', device: req.mgDevice ?? null };
      const isClaim = action === 'claim';
      if (typeof activatorStore[isClaim ? 'claim' : 'report'] !== 'function') {
        return sendJson(res, 501, { error: 'activator not wired' });
      }
      let body;
      try {
        const raw = await readBody(req, (isClaim ? 32 : 8) * 1024);
        body = isClaim && raw.length === 0 ? {} : JSON.parse(raw);
      } catch (err) {
        if (err?.status === 413) return sendJson(res, 413, { error: 'payload too large' });
        return sendJson(res, 400, { error: 'invalid JSON body' });
      }
      if (isClaim && (!body || typeof body !== 'object' || Array.isArray(body))) {
        return sendJson(res, 400, { error: 'invalid JSON body' });
      }
      if (!isClaim && (typeof body?.claimId !== 'string' || !body.claimId)) {
        return sendJson(res, 400, { error: 'claimId required' });
      }
      const result = isClaim ? await activatorStore.claim(providerId, body, authCtx)
        : await activatorStore.report(providerId, body.claimId, body, authCtx);
      if (result && typeof result.status === 'number' && 'body' in result) return sendJson(res, result.status, result.body);
      return sendJson(res, 200, result);
    }
    return NOT_HANDLED;
  };
}
