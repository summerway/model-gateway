// config.js — config directory loader + validation + env secret refs.
// Layout (see config/config.example.yaml):
//   providers[]: {id, driver, baseUrl, apiKeyRef, models[], anthropicBaseUrl?}
//   gateway:     {host, port, keys[]} — keys 条目为字符串或 {key, app, device?, note?}（per-app × 设备归因）
//   jobs:        {probe{...}, activate{...}}
//   notify:      {smtpUrl, from?, to?}
// apiKeyRef resolves at runtime: "env:VAR" / "env:VAR:default".

import { readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { parseYaml } from './yaml.js';
import { getManifest, driverNames, hasDriver } from './providers/index.js';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * Resolve a secret reference at runtime.
 * Supported forms:
 *   "env:VAR_NAME"         — required env var; missing → null
 *   "env:VAR_NAME:default" — fallback default when var missing/empty
 *   "plain"                — treated as a warning-worthy literal (returned as-is)
 */
export function resolveRef(ref, env = process.env) {
  if (typeof ref !== 'string') return null;
  if (ref.startsWith('env:')) {
    const rest = ref.slice(4);
    const first = rest.indexOf(':');
    const name = first === -1 ? rest : rest.slice(0, first);
    const fallback = first === -1 ? null : rest.slice(first + 1);
    const value = env[name];
    if (value !== undefined && value !== '') return value;
    return fallback;
  }
  return ref; // literal — discouraged for keys, fine for model names etc.
}

const LEGACY_SECTIONS = ['claude', 'embeddings', 'imageGeneration', 'codexResetForecast'];
const LEGACY_ACTIVATION = ['model', 'codexModel', 'claudeModel', 'claudeCliTimeoutSec',
  'claudeTokenRefreshMarginSec', 'geminiModel', 'geminiCliTimeoutSec'];
const mapping = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && Boolean(value.trim());

function rejectLegacy(raw, source) {
  const paths = LEGACY_SECTIONS.filter(key => Object.hasOwn(raw, key));
  for (const key of LEGACY_ACTIVATION) {
    if (Object.hasOwn(raw.jobs?.activate ?? {}, key)) paths.push(`jobs.activate.${key}`);
  }
  if (Array.isArray(raw.providers)) raw.providers.forEach((provider, index) => {
    if (mapping(provider) && Object.hasOwn(provider, 'type')) paths.push(`providers[${index}].type`);
  });
  if (paths.length) throw new ConfigError(`${source}: legacy config keys (${paths.join(', ')}); run npm run config:migrate`);
}

function isChat(manifest) {
  return manifest.role === 'routable' && manifest.capabilities.transport?.endpoints?.some(
    endpoint => endpoint === 'chat' || endpoint === 'responses',
  );
}

/** Display-only topology declarations; credentials and routing never come from this section. */
function normalizeTopology(raw, { apps, providers }) {
  if (raw === undefined) raw = {};
  const mapping = (value, where) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ConfigError(`${where}: expected a mapping`);
  };
  mapping(raw, 'topology');
  const list = (key) => {
    const value = raw[key] === undefined ? [] : raw[key];
    if (!Array.isArray(value)) throw new ConfigError(`topology.${key}: expected a list`);
    return value;
  };
  const slug = (value, where) => {
    if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(value)) throw new ConfigError(`${where}: expected a lowercase slug`);
    return value;
  };
  const label = (value, where) => {
    if (typeof value !== 'string' || !value.trim()) throw new ConfigError(`${where}: expected a non-empty label`);
    return value.trim();
  };
  const unique = (set, value, where) => {
    if (set.has(value)) throw new ConfigError(`${where}: duplicate ${value}`);
    set.add(value);
  };
  const collectorIds = new Set();
  const collectors = list('collectors').map((entry, i) => {
    const where = `topology.collectors[${i}]`;
    mapping(entry, where);
    const id = slug(entry.id, `${where}.id`);
    unique(collectorIds, id, `${where}.id`);
    return { id, label: label(entry.label, `${where}.label`) };
  });
  const connections = new Set();
  const directConnections = list('directConnections').map((entry, i) => {
    const where = `topology.directConnections[${i}]`;
    mapping(entry, where);
    const app = slug(entry.app, `${where}.app`);
    const device = slug(entry.device, `${where}.device`);
    if (device.length > 32) throw new ConfigError(`${where}.device: must have at most 32 characters`);
    const providerId = entry.providerId;
    if (typeof providerId !== 'string' || !providerId) throw new ConfigError(`${where}.providerId: expected a provider id`);
    if (!providers.has(providerId)) throw new ConfigError(`${where}.providerId: unknown provider ${providerId}`);
    unique(connections, JSON.stringify([app, device, providerId]), where);
    let collectorId;
    if (entry.collectorId !== undefined) {
      collectorId = slug(entry.collectorId, `${where}.collectorId`);
      if (!collectorIds.has(collectorId)) throw new ConfigError(`${where}.collectorId: unknown collector ${collectorId}`);
    }
    apps.add(app); // Official direct clients need no gateway key.
    return { app, device, providerId, ...(collectorId === undefined ? {} : { collectorId }) };
  });
  const groupIds = new Set(), members = new Set();
  const appGroups = list('appGroups').map((entry, i) => {
    const where = `topology.appGroups[${i}]`;
    mapping(entry, where);
    const id = slug(entry.id, `${where}.id`);
    unique(groupIds, id, `${where}.id`);
    if (!Array.isArray(entry.apps) || !entry.apps.length) throw new ConfigError(`${where}.apps: expected a non-empty list`);
    const groupApps = entry.apps.map((value, j) => {
      const app = slug(value, `${where}.apps[${j}]`);
      if (!apps.has(app)) throw new ConfigError(`${where}.apps[${j}]: unknown app ${app}`);
      unique(members, app, `${where}.apps[${j}]`);
      return app;
    });
    const icon = entry.icon === undefined ? undefined : slug(entry.icon, `${where}.icon`);
    return { id, label: label(entry.label, `${where}.label`), ...(icon === undefined ? {} : { icon }), apps: groupApps };
  });
  return { appGroups, collectors, directConnections };
}

/**
 * Normalize providers[].models entries: "name" strings or {id, modalities,
 * visionRouting} objects → { ids, defs, routing } (modalities default ['text'];
 * routing: modelId → {strategy, target}，仅形状校验，交叉校验在 validateConfig 主流程).
 */
function normalizeModels(rawModels, where, errors, required) {
  if (!required && rawModels === undefined) rawModels = [];
  if (!Array.isArray(rawModels) || (required && rawModels.length === 0)) {
    errors.push(`${where}.models: ${required ? 'required non-empty list' : 'must be a list'}`);
    return null;
  }
  const ids = [];
  const defs = {};
  const routing = {};
  for (const m of rawModels) {
    if (nonempty(m)) {
      ids.push(m);
      defs[m] = ['text'];
    } else if (m && typeof m === 'object' && typeof m.id === 'string' && m.id) {
      let mods = ['text'];
      if (m.modalities !== undefined && m.modalities !== null) {
        if (Array.isArray(m.modalities) && m.modalities.every((x) => typeof x === 'string' && x)) {
          mods = [...m.modalities];
        } else {
          errors.push(`${where}.models[${m.id}].modalities: must be a list of strings`);
        }
      }
      if (m.visionRouting !== undefined && m.visionRouting !== null) {
        const vr = m.visionRouting;
        if (!vr || typeof vr !== 'object' || Array.isArray(vr)) {
          errors.push(`${where}.models[${m.id}].visionRouting: must be a mapping {strategy, target}`);
        } else if (vr.strategy !== 'reroute') {
          errors.push(`${where}.models[${m.id}].visionRouting.strategy: only 'reroute' is supported (v1)`);
        } else if (typeof vr.target !== 'string' || !vr.target) {
          errors.push(`${where}.models[${m.id}].visionRouting.target: required non-empty string`);
        } else if (vr.uncertain !== undefined && vr.uncertain !== null && vr.uncertain !== 'pixels' && vr.uncertain !== 'consumed') {
          errors.push(`${where}.models[${m.id}].visionRouting.uncertain: only 'pixels' or 'consumed' are supported (v1.1)`);
        } else {
          // uncertain 缺省即 'pixels'（v1 行为）；仅显式 'consumed' 才写入规则，保持目录归一形态最小
          routing[m.id] = vr.uncertain === 'consumed'
            ? { strategy: vr.strategy, target: vr.target, uncertain: 'consumed' }
            : { strategy: vr.strategy, target: vr.target };
        }
      }
      ids.push(m.id);
      defs[m.id] = mods;
    } else {
      errors.push(`${where}.models: entries must be strings or {id, modalities} objects`);
    }
  }
  return { ids, defs, routing };
}

function coerceJobNumbers(job, { intervalSec, cacheTtlSec, backoffStartSec, backoffMaxSec, authBackoffSec, timeoutSec }) {
  const out = { ...job };
  for (const [key, def] of Object.entries({
    intervalSec,
    cacheTtlSec,
    backoffStartSec,
    backoffMaxSec,
    authBackoffSec,
    timeoutSec,
  })) {
    if (out[key] === undefined || out[key] === null) out[key] = def;
    if (typeof out[key] !== 'number' || !Number.isFinite(out[key]) || out[key] <= 0) {
      throw new ConfigError(`jobs: ${key} must be a positive number`);
    }
  }
  return out;
}

const positive = value => Number.isFinite(value) && value > 0;
const httpUrl = value => typeof value === 'string' && /^https?:\/\//.test(value);

function providerBlock(parent, key, where, errors, fields, required = []) {
  if (!Object.hasOwn(parent, key)) return undefined;
  const value = parent[key];
  if (!mapping(value)) {
    errors.push(`${where}.${key}: must be a mapping`);
    return undefined;
  }
  for (const [field, valid] of Object.entries(fields)) {
    if ((Object.hasOwn(value, field) || required.includes(field)) && !valid(value[field])) {
      errors.push(`${where}.${key}.${field}: ${required.includes(field) ? 'required' : 'invalid value'}`);
    }
  }
  return { ...value };
}

function normalizeProvider(raw, manifest, norm, where, errors) {
  const boolean = value => typeof value === 'boolean';
  const positiveInt = value => Number.isInteger(value) && value > 0;
  const enabled = raw.enabled ?? true;
  const activation = providerBlock(raw, 'activation', where, errors, {
    enabled: boolean, model: nonempty, fallbackModel: nonempty, cliTimeoutSec: positive,
    tokenRefreshMarginSec: value => Number.isFinite(value) && value >= 0,
  });
  const observed = providerBlock(raw, 'observed', where, errors, { enabled: boolean });
  const endpoints = providerBlock(raw, 'endpoints', where, errors, {});
  if (endpoints) {
    const images = providerBlock(endpoints, 'images', `${where}.endpoints`, errors, {
      model: nonempty, size: nonempty, quality: nonempty, budgetPerDay: positiveInt,
    }, ['model']);
    const embeddings = providerBlock(endpoints, 'embeddings', `${where}.endpoints`, errors, {
      defaultDimensions: positiveInt, batchSize: positiveInt,
    });
    if (images) endpoints.images = images;
    if (embeddings) endpoints.embeddings = embeddings;
    if (Object.hasOwn(endpoints, 'images') && raw.driver !== 'codex') errors.push(`${where}.endpoints.images: requires codex driver`);
    if (Object.hasOwn(endpoints, 'embeddings') && raw.driver !== 'dashscope') errors.push(`${where}.endpoints.embeddings: requires dashscope driver`);
  }
  const addons = providerBlock(raw, 'addons', where, errors, {});
  if (addons) {
    const resetForecast = providerBlock(addons, 'resetForecast', `${where}.addons`, errors, {
      enabled: boolean, url: httpUrl, intervalSec: positive, timeoutSec: positive,
    });
    if (resetForecast) addons.resetForecast = resetForecast;
    if (Object.hasOwn(addons, 'resetForecast') && raw.driver !== 'codex') errors.push(`${where}.addons.resetForecast: requires codex driver`);
  }
  const quota = providerBlock(raw, 'quota', where, errors, {
    balanceAccessKeyIdRef: nonempty, balanceAccessKeySecretRef: nonempty,
  });
  for (const [key, validate] of Object.entries({ desc: nonempty, region: nonempty, timeoutSec: positive })) {
    if (raw[key] !== undefined && !validate(raw[key])) errors.push(`${where}.${key}: invalid value`);
  }
  return {
    id: raw.id,
    driver: raw.driver,
    type: raw.driver === 'deepseek' ? 'openai' : raw.driver,
    enabled,
    role: manifest.role,
    monitor: manifest.role === 'monitor',
    displayName: raw.displayName ?? null,
    badge: raw.badge ?? null,
    ...(nonempty(raw.plan) ? { plan: raw.plan.trim() } : {}),
    models: norm?.ids ?? [],
    modelDefs: norm?.defs ?? {},
    visionRouting: norm?.routing ?? {},
    fallbackModelMap: raw.fallbackModelMap ?? {},
    baseUrl: raw.baseUrl ?? null,
    anthropicBaseUrl: typeof raw.anthropicBaseUrl === 'string' ? raw.anthropicBaseUrl.replace(/\/+$/, '') : null,
    apiKeyRef: raw.apiKeyRef ?? null,
    ...(raw.driver === 'codex' ? { originator: raw.originator ?? null } : {}),
    ...Object.fromEntries(['desc', 'timeoutSec', 'credentialFile', 'sessionDir', 'region', 'workspaceIdRef']
      .filter(key => Object.hasOwn(raw, key)).map(key => [key, raw[key]])),
    ...(activation && { activation }),
    ...(observed && { observed }),
    ...(endpoints && { endpoints }),
    ...(addons && { addons }),
    ...(quota && { quota }),
  };
}

function projectProviders(allProviders, errors) {
  const enabled = allProviders.filter(provider => provider.enabled);
  const singleton = (group, name) => {
    if (group.length > 1) errors.push(`providers: at most one ${name} entry is supported`);
    return group[0];
  };
  const oneDriver = driver => singleton(allProviders.filter(provider => provider.driver === driver), driver);
  const claude = oneDriver('claude');
  const gemini = oneDriver('gemini');
  const dashscope = oneDriver('dashscope');
  const codex = enabled.filter(provider => provider.driver === 'codex');
  const imageOwner = singleton(codex.filter(provider => provider.endpoints?.images), 'enabled codex endpoints.images');
  const forecastOwner = singleton(codex.filter(provider => provider.addons?.resetForecast), 'enabled codex addons.resetForecast');
  const model = driver => enabled.find(provider => provider.driver === driver
    && provider.activation?.enabled !== false && nonempty(provider.activation?.model))?.activation.model ?? null;
  const claudeActivation = claude?.enabled ? claude.activation : undefined;
  const geminiActivation = gemini?.enabled ? gemini.activation : undefined;
  return {
    claude: !claude?.enabled ? null : {
      enabled: true, displayName: claude.displayName, badge: claude.badge, plan: claude.plan ?? null,
      credentialFile: claude.credentialFile, sessionDir: claude.sessionDir, models: claude.models,
    },
    embeddings: !dashscope?.enabled ? null : {
      type: 'dashscope', apiKeyRef: dashscope.apiKeyRef, workspaceIdRef: dashscope.workspaceIdRef,
      region: dashscope.region ?? 'cn-beijing', models: dashscope.models,
      defaultDimensions: dashscope.endpoints?.embeddings?.defaultDimensions ?? null,
      ...(dashscope.endpoints?.embeddings?.batchSize === undefined ? {} : { batchSize: dashscope.endpoints.embeddings.batchSize }),
      balanceAccessKeyIdRef: dashscope.quota?.balanceAccessKeyIdRef ?? null,
      balanceAccessKeySecretRef: dashscope.quota?.balanceAccessKeySecretRef ?? null,
    },
    imageGeneration: imageOwner ? { ...imageOwner.endpoints.images, provider: imageOwner.id } : null,
    codexResetForecast: forecastOwner ? { enabled: true, ...forecastOwner.addons.resetForecast } : null,
    activation: {
      model: model('glm'),
      codexModel: model('codex'),
      claudeModel: claudeActivation?.enabled === false ? null : claudeActivation?.model ?? null,
      geminiModel: geminiActivation?.enabled === false ? null : geminiActivation?.model ?? null,
      claudeCliTimeoutSec: claudeActivation?.cliTimeoutSec ?? 180,
      geminiCliTimeoutSec: geminiActivation?.cliTimeoutSec ?? 90,
      claudeTokenRefreshMarginSec: claudeActivation?.tokenRefreshMarginSec ?? 900,
    },
  };
}

export function validateConfig(raw, { source = 'config' } = {}) {
  if (!mapping(raw)) throw new ConfigError(`${source}: root must be a mapping`);
  rejectLegacy(raw, source);
  const errors = [];
  const routingModels = new Map();
  const allProviders = [];
  const providers = raw.providers ?? [];
  if (!Array.isArray(providers) || providers.length === 0) {
    errors.push('providers: at least one provider required');
  } else {
    const ids = new Set();
    providers.forEach((p, idx) => {
      const where = `providers[${idx}]`;
      if (!mapping(p)) return errors.push(`${where}: must be a mapping`);
      if (!p.id || typeof p.id !== 'string') errors.push(`${where}.id: required string`);
      else if (ids.has(p.id)) errors.push(`${where}.id: duplicate id "${p.id}"`);
      else ids.add(p.id);
      if (!hasDriver(p.driver)) return errors.push(`${where}.driver: must be one of ${driverNames().join('/')}`);
      const manifest = getManifest(p.driver);
      const enabled = p.enabled ?? true;
      if (p.enabled !== undefined && typeof p.enabled !== 'boolean') errors.push(`${where}.enabled: must be boolean`);
      const required = new Set(manifest.configSchema.required);
      if (p.driver === 'claude') for (const key of ['credentialFile', 'sessionDir']) required.add(key);
      for (const key of ['apiKeyRef', 'workspaceIdRef', 'credentialFile', 'sessionDir']) {
        if (enabled && required.has(key) && !nonempty(p[key])) errors.push(`${where}.${key}: required non-empty string when enabled`);
        else if (p[key] != null && !nonempty(p[key])) errors.push(`${where}.${key}: optional non-empty string`);
      }
      if (p.plan !== undefined && !nonempty(p.plan)) errors.push(`${where}.plan: optional non-empty string`);
      if (p.displayName !== undefined && p.displayName !== null && typeof p.displayName !== 'string') {
        errors.push(`${where}.displayName: optional string (dashboard 展示名；缺省用 id)`);
      }
      if (p.badge !== undefined && p.badge !== null && typeof p.badge !== 'string') {
        errors.push(`${where}.badge: optional string (dashboard 套餐标签，如 "Coding Plan · Max")`);
      }
      if (p.driver === 'codex') {
        // codex: OAuth 凭据在 secrets 目录，不经 baseUrl/apiKeyRef；baseUrl 可选覆盖 backend
        if (p.baseUrl !== undefined && p.baseUrl !== null &&
            (typeof p.baseUrl !== 'string' || !/^https?:\/\//.test(p.baseUrl))) {
          errors.push(`${where}.baseUrl: optional http(s) URL override for codex (not the chat/completions form)`);
        }
        // originator: 可选，上游遥测标识（对齐 pi 原生流量指纹用，如 "pi"）
        if (p.originator !== undefined && p.originator !== null && typeof p.originator !== 'string') {
          errors.push(`${where}.originator: optional string (upstream telemetry label, e.g. "pi")`);
        }
      } else if (required.has('baseUrl')) {
        if ((enabled || p.baseUrl != null) && (typeof p.baseUrl !== 'string' || !/^https?:\/\//.test(p.baseUrl))) {
          errors.push(`${where}.baseUrl: required http(s) URL`);
        }
        if (typeof p.baseUrl === 'string' && !p.baseUrl.endsWith('/chat/completions')) {
          errors.push(`${where}: baseUrl must end with /chat/completions`);
        }
        // anthropicBaseUrl：可选，上游原生 Anthropic Messages 端点根（如智谱
        // https://open.bigmodel.cn/api/anthropic）；声明后 /v1/messages 原样透传（含流式/工具）
        if (p.anthropicBaseUrl !== undefined && p.anthropicBaseUrl !== null &&
            (typeof p.anthropicBaseUrl !== 'string' || !/^https?:\/\//.test(p.anthropicBaseUrl) ||
             /\/v1\/messages\/?$/.test(p.anthropicBaseUrl))) {
          errors.push(`${where}.anthropicBaseUrl: optional http(s) base URL (without /v1/messages)`);
        }
      }
      const norm = normalizeModels(p.models, where, errors, enabled && required.has('models'));
      if (norm && enabled && isChat(manifest)) routingModels.set(idx, norm);
      allProviders.push(normalizeProvider(p, manifest, norm, where, errors));
      if (p.fallbackModelMap !== undefined) {
        // codex 同样支持（生产止血：gpt-6-sol→gpt-6-luna 这类账号拒收改写）；
        // source 允许是本 provider 已有模型（legacy 别名自映射：目录保留旧名、
        // 请求时改写至新模型）；target 必须仍是本 provider owned 模型
        if (!p.fallbackModelMap || typeof p.fallbackModelMap !== 'object' || Array.isArray(p.fallbackModelMap)) {
          errors.push(`${where}.fallbackModelMap: must be a mapping of requested model to this provider's model`);
        } else for (const [requested, target] of Object.entries(p.fallbackModelMap)) {
          if (!requested || !target || typeof target !== 'string' || !norm?.ids.includes(target)) {
            errors.push(`${where}.fallbackModelMap[${requested}]: target must be an owned model`);
          }
        }
      }
    });
  }

  for (const idx of routingModels.keys()) {
    const p = providers[idx];
    if (p?.fallbackModelMap && typeof p.fallbackModelMap === 'object' && !Array.isArray(p.fallbackModelMap)) {
      for (const source of Object.keys(p.fallbackModelMap)) {
        if (![...routingModels.values()].some(owner => owner.ids.includes(source))) {
          errors.push(`providers[${idx}].fallbackModelMap[${source}]: source model is not advertised by any provider`);
        }
      }
    }
  }

  const { activation, ...projections } = projectProviders(allProviders, errors);

  // visionRouting 交叉校验（v1 reroute）：target 必须由某 provider 声明且其所有
  // owner 均声明 image 模态；配了 visionRouting 的模型自己不得声明 image（仅
  // text-only 模型可配）；同一模型跨 provider 声明必须完全一致
  //（运行时 findVisionRouting 取第一个声明，此处校验保证无歧义）。
  {
    const ownersOf = new Map(); // modelId → [{idx, norm}]（所有声明方）
    for (const [idx, norm] of routingModels) {
      for (const mid of norm.ids) {
        if (!ownersOf.has(mid)) ownersOf.set(mid, []);
        ownersOf.get(mid).push({ idx, norm });
      }
    }
    const seenRules = new Map(); // modelId → 首个声明
    for (const [idx, norm] of routingModels) {
      for (const [mid, rule] of Object.entries(norm.routing)) {
        const where = `providers[${idx}].models[${mid}].visionRouting`;
        const prev = seenRules.get(mid);
        if (prev) {
          if (prev.strategy !== rule.strategy || prev.target !== rule.target
            || (prev.uncertain ?? 'pixels') !== (rule.uncertain ?? 'pixels')) {
            errors.push(`${where}: model "${mid}" visionRouting declarations differ across providers`);
          }
          continue;
        }
        seenRules.set(mid, rule);
        const targetOwners = ownersOf.get(rule.target);
        if (!targetOwners?.length) {
          errors.push(`${where}.target: "${rule.target}" is not declared by any provider`);
        } else {
          const lacking = targetOwners
            .filter(({ norm: on }) => !(on.defs[rule.target] ?? []).includes('image'))
            .map(({ idx: oi }) => providers[oi]?.id ?? `providers[${oi}]`);
          if (lacking.length) {
            errors.push(`${where}.target: "${rule.target}" must declare image modality (missing on ${lacking.join(', ')})`);
          }
        }
        const selfImage = (ownersOf.get(mid) ?? [])
          .filter(({ norm: on }) => (on.defs[mid] ?? []).includes('image'))
          .map(({ idx: oi }) => providers[oi]?.id ?? `providers[${oi}]`);
        if (selfImage.length) {
          errors.push(`${where}: model "${mid}" already declares image modality (${selfImage.join(', ')}); visionRouting is for text-only models`);
        }
      }
    }
  }

  // 跨 provider 同名模型能力声明一致性：/v1/models 目录对外每个模型只有一份
  // modalities 声明，分渠道不一致 = 配置错误，直接拒绝（同名模型跨渠道能力
  // 本就应一致；visionRouting 已有同样纪律）。
  {
    const defsSeen = new Map(); // modelId → 首个声明的 modalities
    for (const [idx, norm] of routingModels) {
      for (const mid of norm.ids) {
        const def = norm.defs[mid] ?? ['text'];
        const prev = defsSeen.get(mid);
        if (prev === undefined) defsSeen.set(mid, def);
        else if (JSON.stringify(prev) !== JSON.stringify(def)) {
          errors.push(`providers[${idx}].models: model "${mid}" modalities differ across providers (${JSON.stringify(prev)} vs ${JSON.stringify(def)}); /v1/models 目录无法表达分渠道能力`);
        }
      }
    }
  }

  // modelMeta（可选）：按公开模型 id 的目录元数据本地覆盖 —— /v1/models 富化用
  // （models.dev 基线，此处覆盖优先；x_pi 为客户端（如 pi 扩展）透传白名单块）。
  const knownIds = new Set(allProviders.flatMap(provider => provider.models));
  const modelMeta = normalizeModelMeta(raw.modelMeta, { knownIds, errors });

  const gateway = raw.gateway ?? {};
  const secretRef = /^env:[A-Z_][A-Z0-9_]*$/;
  if (gateway.adminKeyRef !== undefined && (typeof gateway.adminKeyRef !== 'string' || !secretRef.test(gateway.adminKeyRef))) errors.push('gateway.adminKeyRef: expected env:VARIABLE');
  if (gateway.host !== undefined && typeof gateway.host !== 'string') errors.push('gateway.host: must be string');
  if (gateway.port !== undefined && !Number.isInteger(gateway.port)) errors.push('gateway.port: must be integer');
  const rawKeys = gateway.keys ?? [];
  // per-app key 归因（2026-10-26 方案）：条目两种形态，归一化为 {key, app} 列表 ——
  //   - 裸字符串 "env:VAR" / "literal" → { key, app: 'shared' }（兼容旧配置）
  //   - { key: <value-or-env-ref>, app: <slug> } → 结构化（app 缺省 'shared'）
  // 归一化白名单同步新结构（防「配置归一化丢新键」旧坑）：router/usage 只消费
  // 归一化后的 {key, app, note?}；app 进 usage 记录的 client 维度与 /usage 来源筛选。
  const keys = [];
  const seenApps = new Set();
  const seenRefs = new Set();
  if (!Array.isArray(rawKeys) || rawKeys.length === 0) {
    errors.push('gateway.keys: required non-empty list');
  } else {
    rawKeys.forEach((k, i) => {
      if (typeof k === 'string' && k.length > 0) {
        keys.push({ key: k, app: 'shared' });
      } else if (k && typeof k === 'object' && !Array.isArray(k) &&
        typeof k.key === 'string' && k.key.length > 0) {
        keys.push({ key: k.key, app: k.app === undefined ? 'shared' : k.app,
          ...(k.device !== undefined ? { device: k.device } : {}),
          ...(k.note !== undefined ? { note: k.note } : {}) });
      } else {
        errors.push(`gateway.keys[${i}]: must be non-empty string or {key, app, device?, note?}`);
        return;
      }
      const entry = keys.at(-1);
      const where = `gateway.keys[${i}]`;
      // device（MG26）：agent × 设备一把 key；(app, device) 组合唯一，同 app 可在多台设备各一把
      if (entry.device !== undefined && (typeof entry.device !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(entry.device))) {
        errors.push(`${where}.device: must match ^[a-z0-9][a-z0-9-]{0,31}$`);
      }
      const appKey = `${entry.app}@${entry.device ?? ''}`;
      if (typeof entry.app !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(entry.app)) {
        errors.push(`${where}.app: must match ^[a-z0-9][a-z0-9-]*$`);
      } else if (seenApps.has(appKey)) errors.push(`${where}.app: duplicate app "${entry.app}"${entry.device ? ` on device "${entry.device}"` : ''}`);
      seenApps.add(appKey);
      if (entry.note !== undefined && typeof entry.note !== 'string') errors.push(`${where}.note: must be string`);
      // env:VAR 与 env:VAR:default 均引用同一变量；报错不泄露字面量 key。
      const refId = entry.key.startsWith('env:') ? entry.key.split(':').slice(0, 2).join(':') : entry.key;
      if (seenRefs.has(refId)) errors.push(`${where}.key: duplicate key reference`);
      seenRefs.add(refId);
    });
  }

  // per-attempt 超时（issue #3）：流式/非流式各自上限（秒）；超时归 network 类失败
  const timeouts = {
    requestSec: num(gateway.timeouts?.requestSec, 120),
    streamSec: num(gateway.timeouts?.streamSec, 300),
  };
  for (const [k, v] of Object.entries(timeouts)) {
    if (!Number.isFinite(v) || v <= 0) errors.push(`gateway.timeouts.${k}: must be a positive number (seconds)`);
  }
  // provider 熔断器（issue #3）：连续 N 次请求路径 retriable 失败 → 冷却降级到链尾
  const circuit = {
    enabled: gateway.circuit?.enabled ?? true,
    failureThreshold: num(gateway.circuit?.failureThreshold, 3),
    cooldownSec: num(gateway.circuit?.cooldownSec, 120),
  };
  if (typeof circuit.enabled !== 'boolean') errors.push('gateway.circuit.enabled: must be boolean');
  if (!Number.isInteger(circuit.failureThreshold) || circuit.failureThreshold < 1) {
    errors.push('gateway.circuit.failureThreshold: must be an integer >= 1');
  }
  if (!Number.isFinite(circuit.cooldownSec) || circuit.cooldownSec <= 0) {
    errors.push('gateway.circuit.cooldownSec: must be a positive number (seconds)');
  }
  // F7（2026-11-08）：转发请求体 inline 图片字节预算（MiB）。超预算时网关把「已消费」
  // 历史图最老优先替换为占位文本（enforceImageByteBudget）；0 = 关闭。16 为默认。
  const imageByteBudgetMb = num(gateway.imageByteBudgetMb, 16);
  if (!Number.isInteger(imageByteBudgetMb) || imageByteBudgetMb < 0 || imageByteBudgetMb > 4096) {
    errors.push('gateway.imageByteBudgetMb: must be an integer 0-4096 (MiB); 0 disables the image byte budget');
  }

  // pricing：可选模型定价覆盖（$/Mtok），用于使用统计成本折算；缺省从 models.dev 取
  const pricingRaw = raw.pricing ?? {};
  if (typeof pricingRaw !== 'object' || Array.isArray(pricingRaw)) {
    errors.push('pricing: optional mapping of modelId -> {input, output, cacheRead, cacheWrite} ($/Mtok)');
  } else for (const [mid, p] of Object.entries(pricingRaw)) {
    if (!p || typeof p !== 'object') { errors.push(`pricing[${mid}]: must be {input, output, cacheRead, cacheWrite}`); continue; }
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) {
      if (p[k] === undefined) continue; // 缺省顶 0
      if (typeof p[k] !== 'number' || !Number.isFinite(p[k]) || p[k] < 0) {
        errors.push(`pricing[${mid}].${k}: must be a non-negative number ($/Mtok)`);
      }
    }
  }

  if (errors.length > 0) {
    const err = new ConfigError(`${source}: invalid config — ${errors.join('; ')}`);
    err.errors = errors;
    throw err;
  }

  const probe = coerceJobNumbers(raw.jobs?.probe ?? {}, {
    intervalSec: 180,
    cacheTtlSec: 180,
    backoffStartSec: 60,
    backoffMaxSec: 300,
    authBackoffSec: 900,
    timeoutSec: 15,
  });
  const activate = {
    enabled: raw.jobs?.activate?.enabled ?? true,
    ...activation,
    // claude 激活执行方式：host-cli = 委托真 Claude Code CLI 执行器（唯一形态；
    // 2026-10-14 实测订阅 OAuth /v1/messages 客户端指纹门控，进程内直发 429）
    claudeRunner: raw.jobs?.activate?.claudeRunner ?? 'host-cli',
    // 订阅级额度（周/月上限）用完 → 跳过 5h 窗口激活（不发请求、不告警）
    skipWhenExhausted: raw.jobs?.activate?.skipWhenExhausted ?? true,
    delaySec: num(raw.jobs?.activate?.delaySec, 60),
    giveUpAfterSec: num(raw.jobs?.activate?.giveUpAfterSec, 900),
    maxTokens: num(raw.jobs?.activate?.maxTokens, 1),
    timeoutSec: num(raw.jobs?.activate?.timeoutSec, 30),
    backoffStartSec: num(raw.jobs?.activate?.backoffStartSec, 120),
    backoffMaxSec: num(raw.jobs?.activate?.backoffMaxSec, 3600),
  };
  // prompt 仅在显式配置时透传（键缺省保持 activator 内置默认，不用 null 覆盖）
  if (typeof raw.jobs?.activate?.prompt === 'string' && raw.jobs?.activate?.prompt) {
    activate.prompt = raw.jobs.activate.prompt;
  }
  if (typeof activate.enabled !== 'boolean') {
    throw new ConfigError('jobs.activate.enabled: must be boolean');
  }
  if (typeof activate.skipWhenExhausted !== 'boolean') {
    throw new ConfigError('jobs.activate.skipWhenExhausted: must be boolean');
  }
  if (activate.claudeRunner !== 'host-cli') {
    throw new ConfigError("jobs.activate.claudeRunner: only 'host-cli' is supported (direct in-process requests are fingerprint-gated 429)");
  }

  const modelGuard = {
    enabled: raw.jobs?.modelGuard?.enabled ?? false,
    dryRun: raw.jobs?.modelGuard?.dryRun ?? true,
    intervalHours: num(raw.jobs?.modelGuard?.intervalHours, 24),
    modelsDevUrl: raw.jobs?.modelGuard?.modelsDevUrl ?? 'https://models.dev/api.json',
    threshold: num(raw.jobs?.modelGuard?.threshold, 1.3),
    notifyOnNoChange: raw.jobs?.modelGuard?.notifyOnNoChange ?? false,
  };
  if (typeof modelGuard.enabled !== 'boolean') throw new ConfigError('jobs.modelGuard.enabled: must be boolean');
  if (typeof modelGuard.dryRun !== 'boolean') throw new ConfigError('jobs.modelGuard.dryRun: must be boolean');
  if (typeof modelGuard.notifyOnNoChange !== 'boolean') throw new ConfigError('jobs.modelGuard.notifyOnNoChange: must be boolean');
  if (!Number.isFinite(modelGuard.intervalHours) || modelGuard.intervalHours <= 0) {
    throw new ConfigError('jobs.modelGuard.intervalHours: must be a positive number');
  }
  if (!Number.isFinite(modelGuard.threshold) || modelGuard.threshold < 1) {
    throw new ConfigError('jobs.modelGuard.threshold: must be >= 1');
  }

  for (const key of ['observedUsage','codexUsage','modelInbox','agentEndpoints','dashboard']) if (raw[key] !== undefined && (!raw[key] || typeof raw[key] !== 'object' || Array.isArray(raw[key]))) throw new ConfigError(`${key}: expected a mapping`);
  const dashboard = {};
  if (raw.dashboard?.accessKeyRef !== undefined) {
    if (typeof raw.dashboard.accessKeyRef !== 'string' || !secretRef.test(raw.dashboard.accessKeyRef)) throw new ConfigError('dashboard.accessKeyRef: expected env:VARIABLE');
    dashboard.accessKeyRef = raw.dashboard.accessKeyRef;
  }
  if (raw.dashboard?.public !== undefined) {
    if (typeof raw.dashboard.public !== 'boolean' && raw.dashboard.public !== 'private') throw new ConfigError('dashboard.public: expected boolean or "private"');
    dashboard.public = raw.dashboard.public;
  }
  // Mac 采集器推送的订阅用量接收端（Codex + Claude Code）；codexUsage 为旧名，两者同义
  const receiverRaw = raw.observedUsage ?? raw.codexUsage;
  const observedUsage = { enabled: receiverRaw?.enabled ?? false, apiKeyRef: receiverRaw?.apiKeyRef ?? null };
  if (receiverRaw?.apiKeyRef !== undefined && (typeof receiverRaw.apiKeyRef !== 'string' || !secretRef.test(receiverRaw.apiKeyRef))) throw new ConfigError('observedUsage.apiKeyRef: expected env:VARIABLE');
  if (receiverRaw?.devices !== undefined) {
    if (!Array.isArray(receiverRaw.devices)) throw new ConfigError('observedUsage.devices: expected an array');
    const names = new Set();
    observedUsage.devices = receiverRaw.devices.map((device) => {
      if (!device || typeof device.name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(device.name) || names.has(device.name)) throw new ConfigError('observedUsage.devices: expected unique device names');
      if (typeof device.keyRef !== 'string' || !secretRef.test(device.keyRef)) throw new ConfigError('observedUsage.devices.keyRef: expected env:VARIABLE');
      names.add(device.name);
      return { name: device.name, keyRef: device.keyRef };
    });
  }
  // 设备心跳（MG27）：入网 key 只允许上报心跳（标「待注册」）；offlineAfterSec = 判离线阈值（默认 900）
  if (receiverRaw?.enrollKeyRef !== undefined) {
    if (typeof receiverRaw.enrollKeyRef !== 'string' || !secretRef.test(receiverRaw.enrollKeyRef)) throw new ConfigError('observedUsage.enrollKeyRef: expected env:VARIABLE');
    observedUsage.enrollKeyRef = receiverRaw.enrollKeyRef;
  }
  observedUsage.offlineAfterSec = receiverRaw?.offlineAfterSec ?? 900;
  if (!Number.isInteger(observedUsage.offlineAfterSec) || observedUsage.offlineAfterSec < 60) throw new ConfigError('observedUsage.offlineAfterSec: integer >= 60');
  if (typeof observedUsage.enabled !== 'boolean' || (observedUsage.enabled && !observedUsage.apiKeyRef && !observedUsage.devices?.length)) throw new ConfigError('observedUsage: enabled requires apiKeyRef: env:VARIABLE or devices');
  const codexUsage = observedUsage;
  // Agent 端点映射来源：skills 仓 distribution.json（只读挂载）；缺省 = 不读取，页面全部归为业务应用
  const agentEndpoints = { file: raw.agentEndpoints?.file ?? null, intervalSec: raw.agentEndpoints?.intervalSec ?? 60 };
  if (agentEndpoints.file !== null && (typeof agentEndpoints.file !== 'string' || !agentEndpoints.file)) throw new ConfigError('agentEndpoints.file: expected a file path');
  if (!Number.isInteger(agentEndpoints.intervalSec) || agentEndpoints.intervalSec < 30) throw new ConfigError('agentEndpoints.intervalSec: integer >= 30');
  const modelInbox = { publicUrl: raw.modelInbox?.publicUrl ?? null };
  if (modelInbox.publicUrl !== null) {
    let url; try { url = new URL(modelInbox.publicUrl); } catch { throw new ConfigError('modelInbox.publicUrl: expected http(s) URL'); }
    if (!['http:','https:'].includes(url.protocol) || url.username || url.password) throw new ConfigError('modelInbox.publicUrl: expected http(s) URL without credentials');
  }
  const topologyProviders = new Set(allProviders.map(provider => provider.id));
  if (observedUsage.enabled) topologyProviders.add('claude');
  if (observedUsage.enabled || allProviders.some(provider => provider.driver === 'codex' && provider.enabled)) topologyProviders.add('codex-local');
  if (observedUsage.enabled) topologyProviders.add('gemini'); // Antigravity CLI 订阅直连位
  const topology = normalizeTopology(raw.topology, { apps: new Set(keys.map((k) => k.app)), providers: topologyProviders });
  return {
    source,
    gateway: {
      host: gateway.host ?? '0.0.0.0',
      port: gateway.port ?? 8080,
      keys,
      ...(gateway.adminKeyRef === undefined ? {} : { adminKeyRef: gateway.adminKeyRef }),
      timeouts,
      circuit,
      imageByteBudgetMb,
    },
    allProviders,
    providers: allProviders.filter(provider => provider.enabled && isChat(getManifest(provider.driver))),
    ...projections,
    observedUsage,
    dashboard,
    codexUsage,
    modelInbox,
    agentEndpoints,
    topology,
    jobs: {
      probe: { enabled: raw.jobs?.probe?.enabled ?? true, ...probe },
      activate,
      modelGuard,
    },
    pricing: normalizePricing(pricingRaw),
    modelMeta,
    notify: {
      smtpUrl: raw.notify?.smtpUrl ?? null,
      from: raw.notify?.from ?? null,
      to: raw.notify?.to ?? null,
    },
  };
}

function num(v, def) {
  return v === undefined || v === null ? def : v;
}

/** pricing 覆盖归一化：非负数缺省顶 0（$/Mtok）。 */
function normalizePricing(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [mid, p] of Object.entries(raw)) {
    if (!p || typeof p !== 'object') continue;
    out[mid] = {
      input: num(p.input, 0), output: num(p.output, 0),
      cacheRead: num(p.cacheRead, 0), cacheWrite: num(p.cacheWrite, 0),
    };
  }
  return out;
}

/** modelMeta 归一化：仅收已声明的键，空条目报错；未知模型 id 报错。
 *  x_pi 白名单：thinkingLevelMap（level → string|null 映射，透传给目录拉取端）。 */
function normalizeModelMeta(raw, { knownIds, errors }) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('modelMeta: optional mapping of modelId -> {name?, contextWindow?, maxTokens?, reasoning?, input?, x_pi?}');
    return {};
  }
  const out = {};
  for (const [mid, c] of Object.entries(raw)) {
    const where = `modelMeta[${mid}]`;
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      errors.push(`${where}: must be a mapping {name?, contextWindow?, maxTokens?, reasoning?, input?, x_pi?}`);
      continue;
    }
    if (!knownIds.has(mid)) {
      errors.push(`${where}: model "${mid}" is not declared by any provider`);
      continue;
    }
    const entry = {};
    if (c.name !== undefined && c.name !== null) {
      if (typeof c.name !== 'string' || !c.name) errors.push(`${where}.name: optional non-empty string`);
      else entry.name = c.name;
    }
    for (const [k, min] of [['contextWindow', 1], ['maxTokens', 1]]) {
      if (c[k] === undefined || c[k] === null) continue;
      if (!Number.isInteger(c[k]) || c[k] < min) errors.push(`${where}.${k}: optional integer >= ${min}`);
      else entry[k] = c[k];
    }
    if (c.reasoning !== undefined && c.reasoning !== null) {
      if (typeof c.reasoning !== 'boolean') errors.push(`${where}.reasoning: optional boolean`);
      else entry.reasoning = c.reasoning;
    }
    if (c.input !== undefined && c.input !== null) {
      if (!Array.isArray(c.input) || !c.input.length || !c.input.every((x) => typeof x === 'string' && x)) {
        errors.push(`${where}.input: optional non-empty list of modality strings (e.g. [text, image, pdf])`);
      } else entry.input = [...c.input];
    }
    if (c.x_pi !== undefined && c.x_pi !== null) {
      const x = c.x_pi;
      if (!x || typeof x !== 'object' || Array.isArray(x)) {
        errors.push(`${where}.x_pi: optional mapping {thinkingLevelMap, cost}`);
      } else {
        const tlm = x.thinkingLevelMap;
        const cost = x.cost;
        if (tlm === undefined && cost === undefined) {
          errors.push(`${where}.x_pi: optional mapping {thinkingLevelMap, cost} (empty x_pi not allowed)`);
        } else {
          if (tlm !== undefined) {
            if (typeof tlm !== 'object' || Array.isArray(tlm)
              || !Object.values(tlm).every((v) => v === null || typeof v === 'string')) {
              errors.push(`${where}.x_pi.thinkingLevelMap: mapping of level -> string|null`);
            } else entry.x_pi = { ...(entry.x_pi ?? {}), thinkingLevelMap: { ...tlm } };
          }
          if (cost !== undefined) {
            const bad = ['input', 'output'].some((k) => !Number.isFinite(cost[k]) || cost[k] < 0)
              || Object.entries(cost).some(([k, v]) => !['input', 'output', 'cacheRead', 'cacheWrite'].includes(k) || !Number.isFinite(v) || v < 0);
            if (bad) {
              errors.push(`${where}.x_pi.cost: {input, output, cacheRead?, cacheWrite?} non-negative numbers ($/Mtok, pi 端展示口径)`);
            } else {
              entry.x_pi = {
                ...(entry.x_pi ?? {}),
                cost: {
                  input: cost.input, output: cost.output,
                  cacheRead: cost.cacheRead ?? 0, cacheWrite: cost.cacheWrite ?? 0,
                },
              };
            }
          }
        }
      }
    }
    if (!Object.keys(entry).length) errors.push(`${where}: empty entry`);
    else out[mid] = entry;
  }
  return out;
}

const CONFIG_BASENAMES = ['config'];
const CONFIG_EXTS = ['.yaml', '.yml', '.json'];

/** 找到配置目录下的 config 文件路径（loadConfig 同规则；找不到抛 ConfigError）。 */
export function findConfigFile(dir = 'config') {
  let found = null;
  const names = readdirSync(dir);
  for (const base of CONFIG_BASENAMES) {
    for (const ext of CONFIG_EXTS) {
      if (names.includes(base + ext)) {
        found = join(dir, base + ext);
        break;
      }
    }
    if (found) break;
  }
  if (!found) {
    throw new ConfigError(`no config file found in ${dir} (expected config.yaml|config.yml|config.json)`);
  }
  return found;
}

/**
 * Load config from a directory: config.{yaml,yml,json} (first match wins).
 * YAML parsed by the in-repo subset parser; JSON natively.
 * Throws ConfigError on missing dir/file, unreadable file, or validation failure.
 */
export function loadConfig(dir = 'config') {
  let found;
  try {
    found = findConfigFile(dir);
  } catch {
    throw new ConfigError(`config dir not readable: ${dir}`);
  }

  let text;
  try {
    text = readFileSync(found, 'utf8');
  } catch (e) {
    throw new ConfigError(`cannot read ${found}: ${e.message}`);
  }

  let raw;
  try {
    raw = extname(found) === '.json' ? JSON.parse(text) : parseYaml(text);
  } catch (e) {
    throw new ConfigError(`cannot parse ${found}: ${e.message}`);
  }
  return validateConfig(raw, { source: found });
}

/** provider 展示名：displayName 非空用之，否则 id。 */
export function providerDisplayName(p) {
  return typeof p.displayName === 'string' && p.displayName ? p.displayName : p.id;
}
