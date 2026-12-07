// Offline fixtures for the real dashboard. No production state or jobs are changed here.
import { createHash } from 'node:crypto';
import { normalizeOverrides } from './monitor/pricing.js';

export function isDemo(env = process.env) {
  return env.MODEL_GATEWAY_DEMO === '1';
}

/** Guard every hop, including redirects from a loopback server. Returns a disposer. */
export function installFetchGuard(events) {
  const original = globalThis.fetch;
  const check = url => {
    const host = url.hostname;
    if (['http:', 'https:'].includes(url.protocol)
      && (host === 'localhost' || host === '[::1]' || /^127(?:\.\d+){3}$/.test(host))) return;
    events.record('demo_fetch_blocked', { url: url.href });
    throw new Error(`DEMO MODE: external fetch blocked (${url.origin})`);
  };
  globalThis.fetch = async (input, init) => {
    let request = new Request(input, init);
    for (let hop = 0; ; hop++) {
      check(new URL(request.url));
      const response = await original(request.clone(), { redirect: 'manual' });
      const location = response.headers.get('location');
      if (![301, 302, 303, 307, 308].includes(response.status) || !location || request.redirect === 'manual') return response;
      await response.body?.cancel();
      if (request.redirect === 'error' || hop >= 20) throw new TypeError('fetch redirect rejected');
      const next = new URL(location, request.url);
      check(next);
      const headers = new Headers(request.headers);
      if (next.origin !== new URL(request.url).origin) {
        for (const name of ['authorization', 'proxy-authorization', 'cookie']) headers.delete(name);
      }
      const toGet = ((response.status === 301 || response.status === 302) && request.method === 'POST')
        || (response.status === 303 && !['GET', 'HEAD'].includes(request.method));
      if (toGet) {
        for (const name of [...headers.keys()]) if (name.startsWith('content-')) headers.delete(name);
      }
      request = new Request(next, { method: toGet ? 'GET' : request.method, headers,
        body: toGet ? undefined : request.body, duplex: 'half', signal: request.signal, redirect: request.redirect });
    }
  };
  return () => { globalThis.fetch = original; };
}

// Small frozen models.dev sample (2026-11-04), $/M tokens. Demo never refreshes it.
const MODELS = {
  'glm-5.3': { name: 'GLM-5.3', input: 1.4, output: 4.4, cacheRead: 0.26, released: '2026-08-14' },
  'deepseek-v4-pro': { name: 'DeepSeek V4 Pro', input: 1.74, output: 3.48, released: '2026-08-13' },
  'deepseek-flash': { name: 'DeepSeek V4.1 Flash 1017', input: 0.15, output: 0.6, cacheRead: 0.003, released: '2026-10-17' },
  'gpt-6-sol': { name: 'GPT-6 Sol', input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, released: '2026-09-22' },
  'gpt-6.1-sol': { name: 'GPT-6.1 Sol', input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, released: '2026-09-29' },
  'gpt-6-luna': { name: 'GPT-6 Luna', input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  'claude-sonnet-5-5': { name: 'Claude Sonnet 5.5', input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-haiku-5-5': { name: 'Claude Haiku 5.5', input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};

/** 演示用设备 / agent / 端点注册表（distribution.json v2 形态，MG29）。 */
export const DEMO_DISTRIBUTION = {
  version: 2,
  agents: {
    'claude-code': { label: 'Claude Code', icon: 'claudecode' },
    openclaw: { label: 'OpenClaw', icon: 'openclaw' },
    codex: { label: 'Codex', icon: 'codex' },
  },
  devices: {
    macbook: { label: 'MacBook', platform: 'mac' },
    'linux-box': { label: 'Linux Box', platform: 'nas' },
    'windows-pc': { label: 'Windows PC', platform: 'windows' },
  },
  endpoints: {
    'claude-code': { agent: 'claude-code', devices: ['macbook'], dir: '~/.claude/skills' },
    openclaw: { agent: 'openclaw', devices: ['linux-box'], dir: '/srv/openclaw/skills' },
    codex: { agent: 'codex', devices: ['macbook'], dir: '~/.codex/skills' },   // 订阅直连，无网关 key
  },
  skills: {},
};

export function seedDemo({ usageLog, events, quotaProbe, activator, inbox, pricing, now = Date.now() }) {
  const stamp = ms => new Date(ms).toISOString();
  pricing.overrides = normalizeOverrides(MODELS);
  pricing.names = new Map(Object.entries(MODELS).map(([id, m]) => [id, m.name]));
  let seed = 1010;
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const clients = ['claude-code', 'codex-cli', 'openclaw', 'notebook', 'automation'];
  const devices = ['macbook', 'linux-box', 'windows-pc'];
  const routes = [
    ['glm-coding', 'glm-5.3'], ['deepseek', 'deepseek-v4-pro'], ['deepseek', 'deepseek-flash'],
    ['openrouter', 'gpt-6-luna'], ['codex', 'gpt-6-sol'], ['openrouter', 'gpt-6-sol'],
  ];
  let records = 0;
  for (let ago = 89; ago >= 0; ago--) {
    const day = new Date(now);
    day.setHours(0, 0, 0, 0);
    day.setDate(day.getDate() - ago);
    const weekend = [0, 6].includes(day.getDay());
    const count = Math.floor((weekend ? 28 : 100) * (0.7 + random() * 0.6));
    const duration = ago === 0 ? now - day.getTime() : 24 * 60 * 60 * 1000;
    for (let i = 0; i < count; i++) {
      const ts = stamp(day.getTime() + Math.floor(duration * (i + 1) / (count + 1)));
      const [providerId, model] = routes[Math.floor(random() * routes.length)];
      const failed = random() < 0.025;
      const fallback = !failed && random() < 0.055 && providerId === 'openrouter' && model === 'gpt-6-luna';
      usageLog.record({ ts, kind: 'served', path: '/v1/chat/completions',
        client: clients[i % clients.length], device: devices[i % devices.length],
        providerId, model: fallback ? 'glm-5.3' : model, upstreamModel: model,
        stream: random() < 0.85, status: failed ? 502 : 200, ok: !failed,
        latencyMs: Math.round(350 + random() * 3800), reported: !failed,
        usage: failed ? null : { input: Math.round(1200 + random() * 14000), output: Math.round(150 + random() * 2400),
          cacheRead: Math.round(random() * 28000), cacheWrite: 0 },
      });
      records++;
      if (i % 4 !== 0) continue;
      for (const [client, provider, observedModel, path] of [
        ['claude-code', 'claude', i % 8 ? 'claude-haiku-5-5' : 'claude-sonnet-5-5', 'claude-code'],
        ['codex', 'codex-local', i % 8 ? 'gpt-6-luna' : 'gpt-6-sol', 'codex-local'],
      ]) {
        usageLog.record({ ts, kind: 'observed', path, client, providerId: provider, model: observedModel,
          device: devices[(i / 4) % devices.length], eventId: `demo:${ago}:${i}:${client}`, reported: true,
          usage: { input: Math.round(2000 + random() * 18000), output: Math.round(500 + random() * 6000),
            cacheRead: Math.round(random() * 85000), cacheWrite: client === 'claude-code' ? Math.round(random() * 10000) : 0 },
        });
        records++;
      }
    }
  }

  const tier = (usedPercent, hours) => ({ usedPercent, resetMs: now + hours * 3600000, resetsAt: stamp(now + hours * 3600000) });
  for (const [id, st] of quotaProbe.state) {
    st.fetchedAt = now;
    st.expiresAt = now + 24 * 3600000;
    st.snapshot = { ok: true, stale: false, fetchedAt: stamp(now),
      // 欠费演示（codex：demo 的 GPT 订阅渠道）——负余额复刻 2026-11 deepseek 事故形态，
      // 供消息提醒铃铛 → 概览卡片高亮链路演示；deepseek 保持正余额对照。代价：codex
      // 不再种 5h 窗口 tiers/激活锚点（glm-coding 与 claude 仍保留该演示）
      ...(st.driver === 'deepseek' || st.driver === 'dashscope'
        ? { balance: { total: '268.50', granted: '18.50', toppedUp: '250.00', currency: 'CNY' }, isAvailable: true }
        : st.driver === 'codex'
        ? { balance: { total: '-3.20', granted: '0', toppedUp: '0', currency: 'CNY' }, isAvailable: false }
        : { level: st.driver === 'claude' ? 'max' : 'pro', tiers: {
            fiveHour: tier(st.driver === 'glm' ? 93 : 38, 3.5),
            weekly: tier(st.driver === 'claude' ? 46 : 27, 92),
          } }),
    };
    if (!st.snapshot.tiers) continue;
    st.localAnchor = { resetMs: now + 3.5 * 3600000, resetsAt: stamp(now + 3.5 * 3600000) };
    if (activator.providers.some(provider => provider.id === id)) {
      activator.state.set(id, { lastResetHandledMs: now - 1.5 * 3600000,
        pendingReset: { ...st.localAnchor, src: 'demo' }, queuedReset: null,
        failures: 0, attempts: 0, nextAttemptAt: 0, activating: false, modelInvalid: null });
    }
  }

  const metadata = id => ({ cost: { input: MODELS[id].input, output: MODELS[id].output },
    modalities: { input: ['text', 'image'], output: ['text'] }, ctx: 1050000,
    released: MODELS[id].released ?? null });
  // 新系列发现卡（复刻 2026-11 deepseek 场景）：无 old、ref=同渠道可比参照、
  // 发现条目上游已弃用 —— 展示发布时间行与「已弃用」标记
  const v4proRef = { cost: { input: MODELS['deepseek-v4-pro'].input, output: MODELS['deepseek-v4-pro'].output },
    modalities: { input: ['text'], output: ['text'] }, ctx: 1050000, released: MODELS['deepseek-v4-pro'].released };
  inbox.items = [{ id: createHash('sha256').update('demo:codex:upgrade:gpt-6.1-sol').digest('hex'),
    kind: 'upgrade', providerId: 'codex', family: 'gpt', old: 'gpt-6-sol', model: 'gpt-6.1-sol',
    info: metadata('gpt-6.1-sol'), oldinfo: metadata('gpt-6-sol'),
    reason: '发现同系列新版本，缓存读取价格更低', status: 'pending', read: false,
    firstSeen: stamp(now - 2 * 3600000), lastSeen: stamp(now),
  }, { id: createHash('sha256').update('demo:deepseek:new-family:deepseek-v4-flash').digest('hex'),
    kind: 'upgrade', providerId: 'deepseek', family: 'deepseek', old: null, model: 'deepseek-v4-flash',
    ref: 'deepseek-v4-pro', refinfo: v4proRef,
    info: { cost: { input: 0.15, output: 0.6, cacheRead: 0.003 }, modalities: { input: ['text', 'image'], output: ['text'] },
      ctx: 1048576, maxout: 393216, released: '2026-10-17', status: 'deprecated' },
    reason: '发现新系列', status: 'pending', read: false,
    firstSeen: stamp(now - 26 * 3600000), lastSeen: stamp(now),
  }];
  events.record('activation', { ts: stamp(now - 1.5 * 3600000), providerId: 'glm-coding', model: 'glm-5.3', ok: true });
  events.record('fallback', { ts: stamp(now - 12 * 60000), model: 'glm-5.3', from: 'glm-coding', to: 'openrouter', status: 429 });
  events.record('probe_error', { ts: stamp(now - 9 * 60000), providerId: 'deepseek', error: 'HTTP 503，稍后重试', failures: 1 });
  events.record('model_inbox_pending', { ts: stamp(now - 5 * 60000), providerId: 'codex', model: 'gpt-6.1-sol' });
  // 设备心跳：两台在线、一台离线、一台待注册（UUID 为演示占位）
  const at = (ms, fn) => { const saved = usageLog.now; usageLog.now = () => ms; try { fn(); } finally { usageLog.now = saved; } };
  for (const [uuid, device, ago, payload] of [
    ['DEMO-0000-MACBOOK', 'macbook', 2, { hostname: 'macbook.local', model: 'MacBookPro18,3', platform: 'mac', agents: [{ agent: 'claude-code' }, { agent: 'codex' }], converge: { ok: true, changed: 0, at: stamp(now - 2 * 60000) } }],
    ['DEMO-0000-LINUXBOX', 'linux-box', 4, { hostname: 'linux-box', model: null, platform: 'nas', agents: [{ agent: 'openclaw' }] }],
    ['DEMO-0000-WINDOWS', 'windows-pc', 190, { hostname: 'windows-pc', model: null, platform: 'windows', agents: [] }],
    ['DEMO-0000-NEWMAC', null, 1, { hostname: 'mac-studio.local', model: 'Mac16,9', platform: 'mac', agents: [{ agent: 'claude-code' }] }],
  ]) at(now - ago * 60000, () => usageLog.upsertPresence({ uuid, device, payload }));
  events.record('demo_seeded', { ts: stamp(now), records, days: 90 });
}
