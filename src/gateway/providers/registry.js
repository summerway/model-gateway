/**
 * providers/registry.js — OAuth 传输目录条目 → 运行时 provider 实例。
 *
 * 职责：
 *  - init() 时按驱动加载运行时（凭据从 secretsDir 加载）
 *  - router 经 get(providerId) 获取运行时
 *  - secrets 缺失不算致命：provider.healthy()=false，fallback 链自动跳过
 *  - /internal/providers 暴露各 codex provider 的 status()（token 健康度）
 */

import { getManifest, loadTransportDriver } from '../../providers/index.js';

/**
 * @param {object} opts
 * @param {string} opts.secretsDir - codex 凭据目录（含 codex.json）
 * @param {object} opts.config - 网关配置（providers 目录）
 * @param {Function} [opts.fetchImpl] - 测试注入（生产用全局 fetch）
 */
export function createProviderRegistry({ secretsDir, config, fetchImpl } = {}) {
  const entries = new Map();
  const pending = new Map();
  let initPromise = null;
  let initialized = false;
  for (const p of config.providers) {
    if (getManifest(p.driver ?? p.type)?.capabilities?.transport?.auth !== 'oauth') continue;
    if (!pending.has(p.id)) pending.set(p.id, p);
  }

  return {
    /** 启动时加载全部 codex secrets（缺失不致命）。 */
    init() {
      if (initialized) return Promise.resolve();
      if (initPromise) return initPromise;
      initPromise = (async () => {
        for (const [id, p] of pending) {
          if (entries.has(id)) continue;
          const transport = await loadTransportDriver(p.driver ?? p.type);
          const runtime = transport.createRuntime({ secretsDir, provider: p, fetchImpl });
          entries.set(id, runtime);
        }
        await Promise.allSettled([...entries.values()].map((c) => c.init()));
        for (const [id, c] of entries) {
          const st = c.status();
          console.log(`[model-gateway] codex provider ${id}: healthy=${st.healthy}${st.reason ? ` (${st.reason})` : ''}`);
        }
        initialized = true;
      })().catch((error) => {
        initPromise = null;
        throw error;
      });
      return initPromise;
    },

    get(providerId) {
      return entries.get(providerId) ?? null;
    },

    /** /internal/providers 数据：codex token 健康度概览。 */
    snapshot() {
      const out = {};
      for (const id of pending.keys()) {
        out[id] = entries.has(id)
          ? entries.get(id).status()
          : { id, healthy: false, reason: initPromise ? 'initializing' : 'not initialized' };
      }
      return out;
    },
  };
}
