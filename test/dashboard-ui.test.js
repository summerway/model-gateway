import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { runInNewContext as runVm } from 'node:vm';
import { createRequestHandler } from '../src/gateway/router.js';
import { buildDashboardData } from '../src/ops/dashboard-data.js';
import { EventLog } from '../src/events.js';

function runInNewContext(script, sandbox = {}) { return runVm(script, { URL, URLSearchParams, AbortController, setTimeout, clearTimeout, ...sandbox }); }

// console 主脚本块（截掉 DOM 副作用的事件绑定段）→ 在 VM 里取前端纯函数
function consoleExports(names) {
  const html = readFileSync(new URL('../src/dashboard/console.html', import.meta.url), 'utf8');
  const block = html.split('<script>').slice(1).map(s => s.split('</script>')[0]).find(s => s.includes('provIcon'));
  assert.ok(block, 'console main script block not found');
  const defs = block.slice(0, block.indexOf("document.addEventListener('change'"));
  return runInNewContext(defs + `\n({ ${names.join(', ')} })`, { matchMedia: () => ({ matches: false }), document: { querySelector: () => null, querySelectorAll: () => [], getElementById: () => ({ innerHTML: '' }), addEventListener() {}, documentElement: { classList: { toggle() {} } } } });
}

// MG24：旧独立页（usage/keys/inbox）与 common.js/common.css 已删除，
// 本文件只保留服务端（buildDashboardData / 静态资源服务）相关用例。

test('probe metadata exposes only safe diagnostics and preserves existing fields',()=>{
  const catalog={providers:[{id:'one',driver:'glm',type:'glm',models:[]}]};
  const data=buildDashboardData({catalog,events:new EventLog(10),quotaStore:{probeIds:()=>['one'],snapshot:()=>({one:{ok:false,lastError:'upstream apiKey=PRIVATE_SENTINEL Bearer SECRET',lastErrorAt:'2026-10-27T00:00:00Z'}})}});
  assert.equal(data.providers[0].healthy,true);
  assert.equal(data.providers[0].healthBasis,'configuration');
  assert.equal(data.providers[0].probe.supported,true);
  assert.equal(data.providers[0].probe.ok,false);
  assert.doesNotMatch(JSON.stringify(data),/PRIVATE_SENTINEL|SECRET/);
  assert.match(data.providers[0].probe.lastError,/凭据不可用/);
});

test('shared assets are allowlisted and unrelated files cannot be served as dashboard assets',async(t)=>{
 const handler=createRequestHandler({config:{gateway:{keys:[]}},catalog:{providers:[]},events:new EventLog(10)});
 const server=http.createServer(handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close());
 const base=`http://127.0.0.1:${server.address().port}`;
 for(const [name,type] of [['topology.css','text/css'],['topology.js','text/javascript']]){const res=await fetch(base+'/dashboard/assets/'+name);assert.equal(res.status,200);assert.match(res.headers.get('content-type'),new RegExp(type));assert.equal(res.headers.get('x-content-type-options'),'nosniff');}
 for(const path of ['/dashboard/assets/index.html','/dashboard/assets/config.yaml','/dashboard/assets/..%2F..%2Fconfig.yaml']){const res=await fetch(base+path);assert.notEqual(res.status,200);}
 // MG24：旧共享资源 common.js / common.css 随旧独立页下线，不再可服务
 for(const name of ['common.css','common.js']){const res=await fetch(base+'/dashboard/assets/'+name);assert.equal(res.status,404,`${name} must be gone`);}
});

// MG73：provider 卡元数据（driver / icon / supportsOnDemandRefresh）从驱动清单透出
test('provider cards expose driver manifest metadata (driver, icon, supportsOnDemandRefresh)', () => {
  const catalog = { providers: [
    { id: 'glm1', driver: 'glm', type: 'glm', models: [] },
    { id: 'gemini', driver: 'gemini', type: 'gemini', monitor: true, models: [] },
    { id: 'legacy', type: 'glm', models: [] }, // 未带 driver 的旧形状：回退 type 作驱动键
  ] };
  const data = buildDashboardData({ catalog, events: new EventLog(10), quotaStore: { snapshot: () => ({}), probeIds: () => [] } });
  const byId = Object.fromEntries(data.providers.map((p) => [p.id, p]));
  assert.equal(byId['glm1'].driver, 'glm');
  assert.equal(byId['glm1'].icon, 'glm');
  assert.equal(byId['glm1'].supportsOnDemandRefresh, false);
  assert.equal(byId['gemini'].icon, 'gemini');
  assert.equal(byId['gemini'].supportsOnDemandRefresh, true);
  assert.equal(byId['gemini'].quotaKind, 'tiers');
  assert.equal(byId['legacy'].driver, 'glm', 'driver 回退 type');
  assert.equal(byId['legacy'].icon, 'glm');
});

// ── MG74B：provIcon 显式声明优先 + subBuckets 快照的可展示口径 ──

test('MG74B provIcon：显式 icon 一锤定音，deepseek-proxy 命中也不得换成 deepseek 标', () => {
  const { provIcon, PICON } = consoleExports(['provIcon', 'PICON']);
  // 显式 icon: 'openai' 的渠道名叫 deepseek-proxy —— 用 OpenAI 标（名称启发式不得覆盖显式声明）
  const explicit = provIcon({ id: 'deepseek-proxy', name: 'deepseek-proxy', icon: 'openai' });
  assert.equal(explicit.src, PICON.openai);
  assert.match(explicit.cls, /invert-d/);
  // 无 icon 时名称启发式照旧生效（driver openai + 名字含 deepseek → deepseek 标）
  const heuristic = provIcon({ id: 'deepseek-proxy', name: 'deepseek-proxy', driver: 'openai' });
  assert.equal(heuristic.src, PICON.deepseek);
  // driver: deepseek / 显式 icon: deepseek 都解析 deepseek 标
  assert.equal(provIcon({ id: 'ds', driver: 'deepseek' }).src, PICON.deepseek);
  assert.equal(provIcon({ id: 'ds', name: 'openai-relay', icon: 'deepseek' }).src, PICON.deepseek);
  // icon: ''（空串）视为缺省 → 回退 driver/名称启发式
  assert.equal(provIcon({ id: 'deepseek-proxy', name: 'deepseek-proxy', icon: '', driver: 'openai' }).src, PICON.deepseek);
  // 显式 icon: 'gemini' 的 unknown 渠道 → gemini 标
  assert.equal(provIcon({ id: 'custom', name: 'custom-relay', icon: 'gemini' }).src, PICON.gemini);
});

test('MG74B provider 卡：仅次级桶的额度快照进入订阅分区（不落入余额/消失）', () => {
  // gemini 观测位：fiveHour/weekly 双 null、subBuckets 非空 —— 数据层产出 quota，
  // quotaKind tiers 维持订阅分区口径（概览/卡片不再因主窗口为空而当作「无快照」）
  const events = new EventLog(10);
  const data = buildDashboardData({
    catalog: { providers: [
      { id: 'gemini', driver: 'gemini', type: 'gemini', monitor: true, displayName: 'Gemini', models: [], modelDefs: {} },
    ] },
    events,
    quotaStore: { snapshot: () => ({}), probeIds: () => [] },
    observedQuota: { snapshot: () => ({ gemini: {
      ok: true, stale: false, fetchedAt: '2026-12-05T08:00:00.000Z', level: null,
      tiers: {
        fiveHour: null, weekly: null,
        subBuckets: [{ id: 'claude-and-gpt-models', label: 'Claude and GPT models', fiveHour: { usedPercent: 50, resetsAt: null }, weekly: { usedPercent: 0, resetsAt: null } }],
      },
    } }) },
  });
  const gemini = data.providers[0];
  assert.equal(gemini.quotaKind, 'tiers');
  assert.ok(gemini.quota, 'subBuckets-only snapshot produces a quota card payload');
  assert.equal(gemini.quota.fiveHour, null);
  assert.equal(gemini.quota.weekly, null);
  assert.equal(gemini.quota.subBuckets.length, 1);
  assert.equal(gemini.supportsOnDemandRefresh, true);
});

// ── MG80：windowStats 副行 / ⚡ 通用门控 / activation_model_invalid 事件格式化 ──

// console 纯渲染函数（带 S 全局：同一 vm 脚本续写赋值，与 dashboard.test.js 同法）
function consoleView(setup = '') {
  const html = readFileSync(new URL('../src/dashboard/console.html', import.meta.url), 'utf8');
  const block = html.split('<script>').slice(1).map(s => s.split('</script>')[0]).find(s => s.includes('quotaCard'));
  assert.ok(block, 'console main script block not found');
  const defs = block.slice(0, block.indexOf("document.addEventListener('change'"));
  const sandbox = { matchMedia: () => ({ matches: false }), document: { querySelector: () => null, querySelectorAll: () => [], getElementById: () => ({ innerHTML: '' }), addEventListener() {}, documentElement: { classList: { toggle() {} } } } };
  return runInNewContext(defs + `\nS = { features: {} };\n${setup}\n({ quotaCard, markersHtml, evDetail, EV, viewEvents })`, sandbox);
}

test('MG80 quotaCard：windowStats 副行「今日激活 X · 本周重置 Y」— 有才渲染，缺失不出现', () => {
  const { quotaCard } = consoleView();
  const soon = new Date(Date.now() + 3600e3).toISOString();
  const base = {
    id: 'glm1', name: '智谱 1', driver: 'glm', type: 'glm', plan: 'Max',
    probe: { supported: true, ok: true, fetchedAt: new Date().toISOString() },
    quota: { fiveHour: { usedPercent: 42, resetsAt: soon }, fetchedAt: new Date().toISOString() },
  };
  // 有 windowStats（store.queryWindowStats 真实口径：每渠道平铺 6 计数）→ 紧凑灰字副行
  const withStats = quotaCard({ ...base, windowStats: { todayActivations: 3, weekActivations: 5, monthActivations: 7, todayResets: 2, weekResets: 4, monthResets: 6 } });
  assert.match(withStats, /今日激活 3 · 本周重置 4/);
  assert.match(withStats, /class="muted" style="font-size:12px">今日激活 3 · 本周重置 4</);
  assert.ok(withStats.indexOf('今日激活 3') > withStats.indexOf('q-body'), '副行落在卡片主体内');
  // 缺失 / null：完全不变（不渲染占位 0）
  assert.doesNotMatch(quotaCard(base), /今日激活|本周重置/);
  assert.doesNotMatch(quotaCard({ ...base, windowStats: null }), /今日激活|本周重置/);
});

test('MG80 markersHtml：⚡ 对任意激活渠道生效（无厂商名单），未知驱动回退通用文案', () => {
  const { markersHtml } = consoleView();
  const bolt = /M9\.5 1 3 9h3\.5L6 15l6\.5-8H9z/; // SVG_BOLT path
  // 未收录进 WIN_COPY 的驱动：active 即点亮（不再限定 ['glm','claude','codex','gemini']）
  const custom = markersHtml({ activation: { active: true }, driver: 'zhipu-x', type: 'zhipu-x' });
  assert.match(custom, bolt);
  assert.match(custom, /额度每 5 小时刷新一批，到期自动启动下一批。/, '未知驱动回退通用 5h 窗口文案');
  assert.match(custom, /运行轨迹见 日志 › 事件。/);
  // 已收录驱动：按驱动键取 WIN_COPY 文案（driver 优先，回退 type）
  assert.match(markersHtml({ activation: { active: true }, driver: 'glm', type: 'zhipu-x' }), /智谱额度每 5 小时一批/);
  assert.match(markersHtml({ activation: { active: true }, driver: null, type: 'codex' }), /ChatGPT 额度每 5 小时刷新一批/);
  // 未激活 / 无 activation → 不点亮（任意驱动，包括四家名单内）
  assert.doesNotMatch(markersHtml({ activation: { active: false }, driver: 'glm', type: 'glm' }), bolt);
  assert.doesNotMatch(markersHtml({ driver: 'gemini', type: 'gemini' }), bolt);
});

test('MG80 事件格式化：activation_model_invalid — warn 标签、模型与原因明细、事件表整行', () => {
  const { evDetail, EV } = consoleView();
  assert.equal(EV.activation_model_invalid[0], 'warn');
  assert.equal(EV.activation_model_invalid[1], '激活模型无效');
  // 有模型：明细 = 模型展示名 · 原因；无模型：只报原因
  assert.equal(evDetail({ type: 'activation_model_invalid', model: 'gpt-6-sol', reason: 'non-text model' }), 'gpt-6-sol · non-text model');
  assert.equal(evDetail({ type: 'activation_model_invalid', reason: 'missing model' }), 'missing model');
  // 事件表整行（EV 标签 + provName/modelLabel 主行 + evDetail 副行）
  const { viewEvents } = consoleView(`S = { features: {}, events: [
    { type: 'activation_model_invalid', providerId: 'gemini', model: 'gemini-4-neon', reason: 'model not in provider models or models.dev catalog', ts: new Date().toISOString() },
  ] };`);
  const out = viewEvents();
  assert.match(out, /chip warn">激活模型无效</);
  assert.match(out, /Gemini · <span[^>]*>gemini-4-neon<\/span>/);
  assert.match(out, /gemini-4-neon · model not in provider models or models\.dev catalog/);
});

// ── MG87：拓扑双视图（近期活跃默认 / 全部配置）— 英文文案覆盖与 S.topologyActivity 水合 ──
test('MG87 topology dual view: EN_TOPO_LABELS covers the new labels; console hydrates S.topologyActivity', () => {
  const html = readFileSync(new URL('../src/dashboard/console.html', import.meta.url), 'utf8');
  // S 水合：/internal/keys 的 topologyActivity 进 S（活跃视图的数据源）
  assert.match(html, /topologyActivity:\s*keysD\.topologyActivity\s*\?\?\s*null,/);
  // EN_TOPO_LABELS 必须覆盖全部新视图键：漏键会让英文界面漏出中文默认文案
  const topoCode = readFileSync(new URL('../src/dashboard/topology.js', import.meta.url), 'utf8');
  const tpCtx = {};
  runVm(topoCode, tpCtx);
  const { EN_TOPO_LABELS } = consoleExports(['EN_TOPO_LABELS']);
  const data = {
    agents: [{ app: 'pi-agent', iconKind: 'pi', devices: ['mac'] }],
    keys: [{ app: 'pi-agent', device: 'mac' }],
    providers: [{ id: 'glm', name: '智谱', models: ['glm-5.3'] }],
    topologyActivity: {
      windowDays: 3,
      edges: [{ client: 'pi-agent', device: 'mac', kind: 'served', providerId: 'glm', requests: 5, tokens: 900, lastActiveDay: '2026-12-06' }],
      modelsByProvider: { glm: [{ model: 'glm-5.3', requests: 5, tokens: 900, lastActiveDay: '2026-12-06' }] },
    },
  };
  const en = tpCtx.MGTopology.html(data, { labels: EN_TOPO_LABELS });
  assert.match(en, /data-tp-view="active"/);
  assert.match(en, /data-tp-view="all"/);
  assert.match(en, /Topology view/);
  assert.doesNotMatch(en, /拓扑视图|近期活跃|全部配置|近 3 天暂无活跃流量|查看全部配置/);
  // 空窗口态英文文案 + 一键切换按钮
  const empty = tpCtx.MGTopology.html({ ...data, topologyActivity: { windowDays: 3, edges: [], modelsByProvider: {} } }, { labels: EN_TOPO_LABELS });
  assert.match(empty, /No active traffic in the last 3 days/);
  assert.match(empty, /View all configuration/);
  assert.match(empty, /data-tp-view="all"/);
});
