// config.test.js — config loading + validation + secret refs.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, validateConfig, resolveRef, ConfigError } from '../src/config.js';

const VALID = {
  gateway: { keys: ['env:GW_KEY'] },
  providers: [
    {
      id: 'glm',
      driver: 'glm',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
      apiKeyRef: 'env:GLM_KEY',
      models: ['glm-5.3'],
      activation: { model: 'glm-5.3-flash' },
    },
  ],
  jobs: { activate: {} },
};

const claude = { id: 'claude', driver: 'claude', credentialFile: '/credentials.json', sessionDir: '/sessions' };
const gemini = { id: 'gemini', driver: 'gemini' };
const codex = { id: 'codex', driver: 'codex', models: ['gpt-6-luna'] };
const dashscope = {
  id: 'dashscope', driver: 'dashscope', apiKeyRef: 'env:DASHSCOPE_KEY', workspaceIdRef: 'env:DASHSCOPE_WORKSPACE',
  models: ['text-embedding-v4'],
};

test('validateConfig accepts a minimal valid config and applies defaults', () => {
  const cfg = validateConfig(structuredClone(VALID));
  assert.equal(cfg.gateway.host, '0.0.0.0');
  assert.equal(cfg.gateway.port, 8080);
  assert.equal(cfg.jobs.probe.intervalSec, 180);
  assert.equal(cfg.jobs.probe.cacheTtlSec, 180);
  assert.equal(cfg.jobs.probe.backoffStartSec, 60);
  assert.equal(cfg.jobs.probe.backoffMaxSec, 300);
  assert.equal(cfg.jobs.probe.authBackoffSec, 900);
  assert.equal(cfg.jobs.activate.delaySec, 60);
  assert.equal(cfg.jobs.activate.maxTokens, 1);
  assert.equal(cfg.jobs.activate.model, 'glm-5.3-flash');
  assert.deepEqual(cfg.topology, { appGroups: [], collectors: [], directConnections: [] });
});

test('topology normalizes display metadata and supports direct-only clients without gateway keys', () => {
  const raw = structuredClone(VALID);
  raw.observedUsage = { enabled: true, apiKeyRef: 'env:USAGE_SYNC_KEY' };
  raw.topology = {
    appGroups: [{ id: 'tools', label: ' 工具 ', icon: 'business', apps: ['shared', 'claude-code'] }],
    collectors: [{ id: 'mac-sync', label: ' Mac 采集 ' }],
    directConnections: [
      { app: 'claude-code', device: 'mac', providerId: 'claude', collectorId: 'mac-sync' },
      { app: 'codex', device: 'mac', providerId: 'codex-local' },
    ],
  };
  const cfg = validateConfig(raw);
  assert.equal(cfg.topology.appGroups[0].label, '工具');
  assert.equal(cfg.topology.collectors[0].label, 'Mac 采集');
  assert.deepEqual(cfg.topology.directConnections, raw.topology.directConnections);
  assert.deepEqual(cfg.gateway.keys.map((k) => k.app), ['shared']);
});

test('topology rejects duplicate memberships and invalid provider or collector references', () => {
  const valid = {
    appGroups: [{ id: 'one', label: 'One', apps: ['shared'] }],
    collectors: [{ id: 'sync', label: 'Sync' }],
    directConnections: [{ app: 'direct', device: 'nas', providerId: 'glm', collectorId: 'sync' }],
  };
  const cases = [
    [null, /topology: expected a mapping/],
    [{ appGroups: {} }, /topology.appGroups.*list/],
    [{ collectors: null }, /topology.collectors.*list/],
    [{ appGroups: [{ id: 'one', label: 'One', apps: ['shared', 'shared'] }] }, /duplicate shared/],
    [{ appGroups: [...valid.appGroups, { id: 'two', label: 'Two', apps: ['shared'] }] }, /duplicate shared/],
    [{ appGroups: [...valid.appGroups, { id: 'one', label: 'Two', apps: ['direct'] }] }, /duplicate one/],
    [{ appGroups: [{ id: 'one', label: 'One', apps: ['missing'] }] }, /unknown app/],
    [{ collectors: [...valid.collectors, ...valid.collectors] }, /duplicate sync/],
    [{ directConnections: [...valid.directConnections, ...valid.directConnections] }, /duplicate/],
    [{ directConnections: [{ ...valid.directConnections[0], providerId: 'missing' }] }, /unknown provider/],
    [{ directConnections: [{ ...valid.directConnections[0], collectorId: 'missing' }] }, /unknown collector/],
    [{ directConnections: [{ ...valid.directConnections[0], device: 'Mac desktop' }] }, /device/],
    [{ appGroups: [{ ...valid.appGroups[0], icon: 'https://example.test/icon.svg' }] }, /icon/],
    [{ collectors: [{ id: 'sync', label: '  ' }] }, /label/],
  ];
  for (const [override, error] of cases) {
    const raw = structuredClone(VALID);
    raw.topology = override === null ? null : { ...valid, ...override };
    assert.throws(() => validateConfig(raw), error);
  }
});

test('unified providers project legacy runtime sections without changing raw order or routing monitors', () => {
  const raw = structuredClone(VALID);
  raw.providers.unshift({ ...gemini, plan: ' Ultra ', activation: { model: 'gemini-cli', cliTimeoutSec: 75 } });
  raw.providers.push(
    { ...claude, displayName: 'Claude', badge: 'Max', plan: 'Max', models: ['claude-haiku-5-5'],
      activation: { model: 'claude-haiku-5-5', cliTimeoutSec: 240, tokenRefreshMarginSec: 0 } },
    { ...codex, activation: { model: 'gpt-6-luna' }, endpoints: { images: { model: 'gpt-image-2', size: 'auto' } },
      addons: { resetForecast: { enabled: false, intervalSec: 300 } } },
    { ...dashscope, endpoints: { embeddings: { defaultDimensions: 1024, batchSize: 10 } },
      quota: { balanceAccessKeyIdRef: 'env:BSS_ID', balanceAccessKeySecretRef: 'env:BSS_SECRET' } },
    { ...VALID.providers[0], id: 'deepseek', driver: 'deepseek', models: ['deepseek-v4-pro'],
      baseUrl: 'https://api.deepseek.com/chat/completions' },
  );
  raw.topology = { directConnections: [{ app: 'gemini-cli', device: 'mac', providerId: 'gemini' }] };
  raw.modelMeta = { 'claude-haiku-5-5': { name: 'Claude Haiku' }, 'text-embedding-v4': { name: 'Embedding' } };
  Object.assign(raw.jobs.activate, { prompt: 'say ok', giveUpAfterSec: 800, claudeRunner: 'host-cli' });
  const before = structuredClone(raw);
  const cfg = validateConfig(raw);
  assert.deepEqual(raw, before);
  assert.deepEqual(cfg.allProviders.map(p => p.id), ['gemini', 'glm', 'claude', 'codex', 'dashscope', 'deepseek']);
  assert.deepEqual(cfg.providers.map(p => p.id), ['glm', 'codex', 'deepseek']);
  assert.equal(cfg.providers[2].type, 'openai');
  assert.equal(cfg.allProviders[0].plan, 'Ultra');
  assert.equal(cfg.allProviders[0].monitor, true);
  assert.equal(cfg.allProviders[4].role, 'routable');
  assert.deepEqual(cfg.claude, {
    enabled: true, credentialFile: claude.credentialFile, sessionDir: claude.sessionDir,
    displayName: 'Claude', badge: 'Max', plan: 'Max', models: ['claude-haiku-5-5'],
  });
  assert.equal(cfg.embeddings.workspaceIdRef, dashscope.workspaceIdRef);
  assert.equal(cfg.embeddings.defaultDimensions, 1024);
  assert.equal(cfg.embeddings.batchSize, 10);
  assert.equal(cfg.embeddings.region, 'cn-beijing');
  assert.equal(cfg.embeddings.balanceAccessKeyIdRef, 'env:BSS_ID');
  assert.equal(cfg.embeddings.balanceAccessKeySecretRef, 'env:BSS_SECRET');
  assert.deepEqual(cfg.imageGeneration, { provider: 'codex', model: 'gpt-image-2', size: 'auto' });
  assert.deepEqual(cfg.codexResetForecast, { enabled: false, intervalSec: 300 });
  assert.equal(cfg.jobs.activate.model, 'glm-5.3-flash');
  assert.equal(cfg.jobs.activate.codexModel, 'gpt-6-luna');
  assert.equal(cfg.jobs.activate.claudeModel, 'claude-haiku-5-5');
  assert.equal(cfg.jobs.activate.geminiModel, 'gemini-cli');
  assert.equal(cfg.jobs.activate.claudeCliTimeoutSec, 240);
  assert.equal(cfg.jobs.activate.geminiCliTimeoutSec, 75);
  assert.equal(cfg.jobs.activate.claudeTokenRefreshMarginSec, 0);
  assert.equal(cfg.jobs.activate.prompt, 'say ok');
  assert.equal(cfg.jobs.activate.giveUpAfterSec, 800);
});

test('all legacy section, provider type and activation keys point to config:migrate', () => {
  const reject = (raw, path) => assert.throws(() => validateConfig(raw), error =>
    error instanceof ConfigError && error.message.includes(path) && error.message.includes('npm run config:migrate'));
  for (const key of ['claude', 'embeddings', 'imageGeneration', 'codexResetForecast']) {
    reject({ ...VALID, [key]: null }, key);
  }
  for (const key of ['model', 'codexModel', 'claudeModel', 'claudeCliTimeoutSec', 'claudeTokenRefreshMarginSec', 'geminiModel', 'geminiCliTimeoutSec']) {
    reject({ ...VALID, jobs: { activate: { [key]: 'legacy' } } }, `jobs.activate.${key}`);
  }
  reject({ ...VALID, providers: [{ ...VALID.providers[0], type: 'glm' }] }, 'providers[0].type');
});

test('glm and codex retain independent activation models and project the first active model', () => {
  for (const [field, base] of [['model', VALID.providers[0]], ['codexModel', codex]]) {
    const entry = (id, model, enabled = true) => ({ ...base, id, enabled, activation: { model } });
    for (const [first, second] of [['m1', 'm1'], ['m1', 'm2'], ['m2', 'm1']]) {
      const providers = [entry('first', first), entry('second', second)];
      for (const order of [providers, [...providers].reverse()]) {
        const cfg = validateConfig({ ...VALID, providers: order });
        assert.equal(cfg.jobs.activate[field], order[0].activation.model);
        assert.deepEqual(cfg.providers.map(p => p.activation), order.map(p => p.activation));
      }
    }
    const active = entry('active', 'm1');
    const inactive = entry('inactive', 'm2', false);
    for (const providers of [[inactive, active], [active, inactive]]) {
      const cfg = validateConfig({ ...VALID, providers });
      assert.equal(cfg.jobs.activate[field], 'm1');
      assert.deepEqual(cfg.providers.map(p => p.id), ['active']);
      assert.deepEqual(cfg.allProviders.map(p => p.id), providers.map(p => p.id));
    }
    assert.equal(validateConfig({ ...VALID, providers: [inactive] }).jobs.activate[field], null);
  }
});

test('a GLM sibling without activation does not conflict with explicitly disabled activation', () => {
  const { activation, ...glm } = VALID.providers[0];
  const providers = [
    { ...glm, activation: { enabled: false, model: 'm1' } },
    { ...glm, id: 'glm-sibling' },
  ];
  assert.equal(validateConfig({ ...VALID, providers }).jobs.activate.model, null);
});

test('disabled activations do not project models even beside explicitly enabled siblings', () => {
  for (const [base, field] of [[VALID.providers[0], 'model'], [codex, 'codexModel']]) {
    const inactive = { ...base, activation: { enabled: false, model: 'inactive-model' } };
    const alsoInactive = { ...base, id: 'also-inactive', activation: { enabled: false, model: 'different-model' } };
    const active = { ...base, id: 'active', activation: { enabled: true, model: 'active-model' } };
    for (const providers of [[inactive, active], [active, inactive]]) {
      const cfg = validateConfig({ ...VALID, providers });
      assert.equal(cfg.jobs.activate[field], 'active-model');
      assert.deepEqual(cfg.providers.map(p => p.activation), providers.map(p => p.activation));
    }
    assert.equal(validateConfig({ ...VALID, providers: [inactive, alsoInactive] }).jobs.activate[field], null);
  }
  const providers = [codex, ...[claude, gemini].map(provider => ({
    ...provider, activation: { enabled: false, model: 'inactive-model' },
  }))];
  const { jobs } = validateConfig({ ...VALID, providers });
  assert.equal(jobs.activate.claudeModel, null);
  assert.equal(jobs.activate.geminiModel, null);
});

test('activation fallbackModel is optional, preserved, and must be a non-empty string', () => {
  const glm = VALID.providers[0];
  const activation = { model: 'auto', fallbackModel: 'glm-5.3-flash' };
  const cfg = validateConfig({ ...VALID, providers: [{ ...glm, activation }] });
  assert.deepEqual(cfg.providers[0].activation, activation);
  assert.equal(cfg.jobs.activate.model, 'auto');
  for (const fallbackModel of ['', ' ', null, 42]) {
    const providers = [{ ...glm, activation: { ...activation, fallbackModel } }];
    assert.throws(() => validateConfig({ ...VALID, providers }), /activation\.fallbackModel/);
  }
});

test('duplicate singleton drivers reject disabled duplicates as well', () => {
  for (const first of [claude, gemini, dashscope]) {
    for (const enabled of [true, false]) {
      const providers = [first, { ...first, id: `${first.id}-2`, enabled }];
      assert.throws(() => validateConfig({ ...VALID, providers }), new RegExp(`at most one ${first.driver}`));
    }
  }
});

test('only enabled codex declarations count toward each addon and image singleton', () => {
  for (const [settings, projection, label] of [
    [{ endpoints: { images: { model: 'image' } } }, 'imageGeneration', 'endpoints.images'],
    [{ addons: { resetForecast: { enabled: true } } }, 'codexResetForecast', 'addons.resetForecast'],
  ]) {
    const owner = { ...codex, ...settings };
    const duplicate = { ...owner, id: 'second' };
    const disabled = { ...duplicate, enabled: false };
    for (const providers of [[owner, duplicate], [duplicate, owner]]) {
      assert.throws(() => validateConfig({ ...VALID, providers }), new RegExp(`at most one enabled codex ${label}`));
    }
    for (const providers of [[disabled, owner], [owner, disabled]]) {
      assert.deepEqual(validateConfig({ ...VALID, providers })[projection], validateConfig({ ...VALID, providers: [owner] })[projection]);
    }
    assert.equal(validateConfig({ ...VALID, providers: [disabled] })[projection], null);
  }
});

test('disabled providers skip runtime requirements and do not project; enabled entries validate requirements', () => {
  const providers = ['glm', 'openai', 'deepseek', 'codex', 'claude', 'dashscope', 'gemini'].map(driver => ({
    id: driver, driver, enabled: false, activation: { model: 'not-active' },
  }));
  const cfg = validateConfig({ ...VALID, providers });
  assert.equal(cfg.allProviders.length, 7);
  assert.deepEqual(cfg.providers, []);
  for (const section of ['claude', 'embeddings', 'imageGeneration', 'codexResetForecast']) assert.equal(cfg[section], null);
  for (const field of ['model', 'codexModel', 'claudeModel', 'geminiModel']) assert.equal(cfg.jobs.activate[field], null);
  for (const provider of providers.filter(p => p.driver !== 'gemini')) {
    assert.throws(() => validateConfig({ ...VALID, providers: [{ ...provider, enabled: true }] }), ConfigError);
  }
  assert.throws(() => validateConfig({ ...VALID, providers: [{ ...gemini, enabled: null }] }), /enabled/);
  assert.throws(() => validateConfig({ ...VALID, providers: [{ ...dashscope, workspaceIdRef: undefined }] }), /workspaceIdRef/);
  assert.throws(() => validateConfig({ ...VALID, providers: [{ ...gemini, plan: ' ' }] }), /plan/);
  assert.throws(() => validateConfig({ ...VALID, providers: [{ ...claude, activation: { cliTimeoutSec: 0 } }] }), /cliTimeoutSec/);
  assert.throws(() => validateConfig({ ...VALID, providers: [{ ...codex, activation: { model: 42 } }] }), /activation.model/);
  assert.throws(() => validateConfig({ ...VALID, jobs: { activate: { claudeRunner: 'direct' } } }), /claudeRunner/);
  assert.deepEqual(validateConfig({ ...VALID, providers: [claude] }).claude.models, []);
  assert.deepEqual(validateConfig({ ...VALID, providers: [{ ...claude, models: [] }] }).claude.models, []);
});

test('validateConfig rejects: no providers / bad driver / baseUrl without chat/completions / dup ids / empty keys', () => {
  const cases = [
    { ...structuredClone(VALID), providers: [] },
    { ...structuredClone(VALID), providers: [{ ...VALID.providers[0], driver: 'nope' }] },
    { ...structuredClone(VALID), providers: [{ ...VALID.providers[0], baseUrl: 'https://x.example/v1' }] },
    {
      ...structuredClone(VALID),
      providers: [structuredClone(VALID.providers[0]), structuredClone(VALID.providers[0])],
    },
    { ...structuredClone(VALID), gateway: { keys: [] } },
  ];
  for (const c of cases) assert.throws(() => validateConfig(c), ConfigError);
});

test('validateConfig: gateway.keys 保留 note，兼容裸字符串 / 缺省 app / 显式 shared', () => {
  for (const shared of ['env:MODEL_GATEWAY_KEY', { key: 'env:MODEL_GATEWAY_KEY' }, { key: 'env:MODEL_GATEWAY_KEY', app: 'shared' }]) {
    const raw = structuredClone(VALID);
    raw.gateway.keys = [shared,
      { key: 'env:GATEWAY_KEY_PI_AGENT', app: 'pi-agent', note: 'models.json provider apiKey' },
      { key: 'literal-legacy', app: 'karakeep', note: '' },
    ];
    assert.deepEqual(validateConfig(raw).gateway.keys, [
      { key: 'env:MODEL_GATEWAY_KEY', app: 'shared' },
      { key: 'env:GATEWAY_KEY_PI_AGENT', app: 'pi-agent', note: 'models.json provider apiKey' },
      { key: 'literal-legacy', app: 'karakeep', note: '' },
    ]);
  }
});

test('validateConfig: 重复 app / env 名（包括 fallback）/ 字面量引用拒绝', () => {
  for (const keys of [
    [{ key: 'env:A', app: 'same' }, { key: 'env:B', app: 'same' }],
    ['env:A', { key: 'env:B', app: 'shared' }],
    [{ key: 'env:A', app: 'a' }, { key: 'env:A', app: 'b' }],
    [{ key: 'env:A:x', app: 'a' }, { key: 'env:A:y', app: 'b' }],
    [{ key: 'env:A', app: 'a' }, { key: 'env:A:x', app: 'b' }],
    [{ key: 'literal-key', app: 'a' }, { key: 'literal-key', app: 'b' }],
  ]) {
    const raw = structuredClone(VALID);
    raw.gateway.keys = keys;
    assert.throws(() => validateConfig(raw), /gateway\.keys.*duplicate/);
  }
});

test('validateConfig: app slug 和 note 类型校验', () => {
  for (const app of ['PI', '-pi', 'pi_agent', 'pi.agent', 'pi agent', '__unmarked__', null]) {
    const raw = structuredClone(VALID);
    raw.gateway.keys = [{ key: 'env:A', app }];
    assert.throws(() => validateConfig(raw), /gateway\.keys.*app/);
  }
  for (const note of [null, 42, {}, [], true]) {
    const raw = structuredClone(VALID);
    raw.gateway.keys = [{ key: 'env:A', app: 'pi-agent', note }];
    assert.throws(() => validateConfig(raw), /gateway\.keys.*note/);
  }
});

test('validateConfig: gateway.keys 负例 —— 空条目/缺 key/坏 app 类型/空 app/数组形态', () => {
  for (const bad of [
    [{}],
    [{ key: '', app: 'x' }],
    [{ app: 'x' }],
    [{ key: 'k', app: 42 }],
    [{ key: 'k', app: '' }],
    [42],
    [['k']],
    ['ok', { key: 'k2', app: 'y' }, { nope: 1 }],
  ]) {
    const raw = structuredClone(VALID);
    raw.gateway.keys = bad;
    assert.throws(() => validateConfig(raw), /gateway\.keys/, JSON.stringify(bad));
  }
});

test('activate defaults remain usable without a vendor activation model', () => {
  const cfg = validateConfig({ gateway: VALID.gateway, providers: [codex] });
  assert.equal(cfg.jobs.activate.enabled, true);
  assert.equal(cfg.jobs.activate.model, null);
  assert.equal(cfg.jobs.activate.codexModel, null);
  assert.equal(cfg.jobs.activate.claudeModel, null);
  assert.equal(cfg.jobs.activate.geminiModel, null);
  assert.equal(cfg.jobs.activate.giveUpAfterSec, 900);
  assert.equal(cfg.jobs.activate.claudeRunner, 'host-cli');
  assert.equal(cfg.jobs.activate.claudeCliTimeoutSec, 180);
  assert.equal(cfg.jobs.activate.geminiCliTimeoutSec, 90);
  assert.equal(cfg.jobs.activate.claudeTokenRefreshMarginSec, 900);
  assert.ok(!('prompt' in cfg.jobs.activate));
});

test('resolveRef: env / env+default / literal', () => {
  const env = { SET_VAR: 'value-1' };
  assert.equal(resolveRef('env:SET_VAR', env), 'value-1');
  assert.equal(resolveRef('env:MISSING_VAR', env), null);
  assert.equal(resolveRef('env:MISSING_VAR:fallback', env), 'fallback');
  assert.equal(resolveRef('plain-literal', env), 'plain-literal');
  assert.equal(resolveRef(null, env), null);
});

test('validateConfig: visionRouting 合法声明归一化（per-provider map，modelDefs 形状不变）', () => {
  const raw = structuredClone(VALID);
  raw.providers[0].models = [
    { id: 'glm-5.3', modalities: ['text'], visionRouting: { strategy: 'reroute', target: 'glm-5.3-flash' } },
    { id: 'glm-5.3-flash', modalities: ['text', 'image'] },
  ];
  const cfg = validateConfig(raw);
  assert.deepEqual(cfg.providers[0].visionRouting, { 'glm-5.3': { strategy: 'reroute', target: 'glm-5.3-flash' } });
  assert.deepEqual(cfg.providers[0].modelDefs, { 'glm-5.3': ['text'], 'glm-5.3-flash': ['text', 'image'] });
  assert.deepEqual(cfg.providers[0].models, ['glm-5.3', 'glm-5.3-flash']);
});

test('validateConfig: visionRouting 负例 —— strategy 仅 reroute / target 非空 / 非对象形态', () => {
  const mk = (vr) => () => {
    const raw = structuredClone(VALID);
    raw.providers[0].models = [
      { id: 'glm-5.3', modalities: ['text'], visionRouting: vr },
      { id: 'glm-5.3-flash', modalities: ['text', 'image'] },
    ];
    return raw;
  };
  assert.throws(() => validateConfig(mk({ strategy: 'transcribe', target: 'glm-5.3-flash' })()),
    /visionRouting\.strategy: only 'reroute' is supported/);
  assert.throws(() => validateConfig(mk({ strategy: 'reroute', target: '' })()),
    /visionRouting\.target: required non-empty string/);
  assert.throws(() => validateConfig(mk({ strategy: 'reroute' })()),
    /visionRouting\.target: required non-empty string/);
  assert.throws(() => validateConfig(mk(['reroute', 'glm-5.3-flash'])()),
    /visionRouting: must be a mapping/);
});

test('validateConfig: visionRouting.uncertain —— consumed 合法归一；pixels/缺省不写入；非法值拒绝', () => {
  const mkModels = (vr) => {
    const raw = structuredClone(VALID);
    raw.providers[0].models = [
      { id: 'glm-5.3', modalities: ['text'], visionRouting: vr },
      { id: 'glm-5.3-flash', modalities: ['text', 'image'] },
    ];
    return raw;
  };
  assert.deepEqual(validateConfig(mkModels({ strategy: 'reroute', target: 'glm-5.3-flash', uncertain: 'consumed' })).providers[0].visionRouting,
    { 'glm-5.3': { strategy: 'reroute', target: 'glm-5.3-flash', uncertain: 'consumed' } });
  assert.deepEqual(validateConfig(mkModels({ strategy: 'reroute', target: 'glm-5.3-flash', uncertain: 'pixels' })).providers[0].visionRouting,
    { 'glm-5.3': { strategy: 'reroute', target: 'glm-5.3-flash' } }, 'pixels 等价缺省，不写入归一形态');
  assert.throws(() => validateConfig(mkModels({ strategy: 'reroute', target: 'glm-5.3-flash', uncertain: 'strip' })),
    /visionRouting\.uncertain: only 'pixels' or 'consumed' are supported/);
});

test('validateConfig: visionRouting.uncertain 跨 provider 声明不一致 → 拒绝', () => {
  const raw = structuredClone(VALID);
  const mkModels = (vr) => [
    { id: 'glm-5.3', modalities: ['text'], visionRouting: vr },
    { id: 'glm-5.3-flash', modalities: ['text', 'image'] },
  ];
  raw.providers = [
    { ...raw.providers[0], models: mkModels({ strategy: 'reroute', target: 'glm-5.3-flash', uncertain: 'consumed' }) },
    { ...raw.providers[0], id: 'glm-2', models: mkModels({ strategy: 'reroute', target: 'glm-5.3-flash' }) },
  ];
  assert.throws(() => validateConfig(raw), /visionRouting declarations differ across providers/);
});

test('validateConfig: visionRouting 负例 —— target 未在目录中声明', () => {
  const raw = structuredClone(VALID);
  raw.providers[0].models = [
    { id: 'glm-5.3', modalities: ['text'], visionRouting: { strategy: 'reroute', target: 'no-such-model' } },
  ];
  assert.throws(() => validateConfig(raw), /target: "no-such-model" is not declared by any provider/);
});

test('validateConfig: visionRouting 负例 —— target 未声明 image 模态', () => {
  const raw = structuredClone(VALID);
  raw.providers[0].models = [
    { id: 'glm-5.3', modalities: ['text'], visionRouting: { strategy: 'reroute', target: 'text-only-model' } },
    { id: 'text-only-model', modalities: ['text'] },
  ];
  assert.throws(() => validateConfig(raw),
    /target: "text-only-model" must declare image modality/);
});

test('validateConfig: visionRouting 负例 —— 配置方自己声明了 image 模态（仅 text-only 可配）', () => {
  const raw = structuredClone(VALID);
  raw.providers[0].models = [
    { id: 'glm-5.3', modalities: ['text', 'image'], visionRouting: { strategy: 'reroute', target: 'glm-5.3-flash' } },
    { id: 'glm-5.3-flash', modalities: ['text', 'image'] },
  ];
  assert.throws(() => validateConfig(raw),
    /model "glm-5.3" already declares image modality/);
});

test('validateConfig: visionRouting 负例 —— 同一模型跨 provider 声明不一致', () => {
  const raw = structuredClone(VALID);
  raw.providers[0].models = [
    { id: 'glm-5.3', modalities: ['text'], visionRouting: { strategy: 'reroute', target: 'glm-5.3-flash' } },
    { id: 'glm-5.3-flash', modalities: ['text', 'image'] },
  ];
  raw.providers.push({
    id: 'glm-backup',
    driver: 'glm',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    apiKeyRef: 'env:GLM_BACKUP_KEY',
    models: [
      { id: 'glm-5.3', modalities: ['text'], visionRouting: { strategy: 'reroute', target: 'text-only-model' } },
      { id: 'glm-5.3-flash', modalities: ['text', 'image'] },
    ],
  });
  assert.throws(() => validateConfig(raw),
    /visionRouting declarations differ across providers/);
});

test('validateConfig: visionRouting 一致声明跨 provider 通过（各声明方均合法）', () => {
  const raw = structuredClone(VALID);
  raw.providers[0].models = [
    { id: 'glm-5.3', modalities: ['text'], visionRouting: { strategy: 'reroute', target: 'glm-5.3-flash' } },
    { id: 'glm-5.3-flash', modalities: ['text', 'image'] },
  ];
  raw.providers.push({
    id: 'glm-backup',
    driver: 'glm',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    apiKeyRef: 'env:GLM_BACKUP_KEY',
    models: [
      { id: 'glm-5.3', modalities: ['text'], visionRouting: { strategy: 'reroute', target: 'glm-5.3-flash' } },
      { id: 'glm-5.3-flash', modalities: ['text', 'image'] },
    ],
  });
  const cfg = validateConfig(raw);
  assert.deepEqual(cfg.providers[1].visionRouting['glm-5.3'], { strategy: 'reroute', target: 'glm-5.3-flash' });
});

test('loadConfig: reads YAML then JSON, prefers yaml; missing dir throws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mgw-cfg-'));
  try {
    writeFileSync(join(dir, 'config.yaml'), [
      'gateway:',
      '  keys:',
      '    - env:GW_KEY',
      'providers:',
      '  - id: a',
      '    driver: glm',
      '    baseUrl: https://a.example/v1/chat/completions',
      '    apiKeyRef: env:A_KEY',
      '    models:',
      '      - m1',
      '    activation:',
      '      model: m1',
    ].join('\n'));
    const cfg = loadConfig(dir);
    assert.equal(cfg.providers[0].id, 'a');
    assert.equal(cfg.jobs.activate.model, 'm1');

    writeFileSync(join(dir, 'config.json'), JSON.stringify(VALID));
    // YAML wins over JSON by basename priority order.
    const cfg2 = loadConfig(dir);
    assert.equal(cfg2.providers[0].id, 'a');

    assert.throws(() => loadConfig(join(dir, 'nope')), ConfigError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig: JSON-only directory works', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mgw-cfg-'));
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify(VALID));
    const cfg = loadConfig(dir);
    assert.equal(cfg.providers[0].type, 'glm');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig: YAML 块序列 visionRouting 解析并挂载（与 config.example.yaml 同写法）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mgw-cfg-'));
  try {
    writeFileSync(join(dir, 'config.yaml'), [
      'gateway:',
      '  keys:',
      '    - env:GW_KEY',
      'providers:',
      '  - id: a',
      '    driver: openai',
      '    baseUrl: https://a.example/v1/chat/completions',
      '    apiKeyRef: env:A_KEY',
      '    models:',
      '      - id: glm-5.3',
      '        modalities:',
      '          - text',
      '        visionRouting:',
      '          strategy: reroute',
      '          target: glm-5.3-flash',
      '      - id: glm-5.3-flash',
      '        modalities:',
      '          - text',
      '          - image',
    ].join('\n'));
    const cfg = loadConfig(dir);
    assert.deepEqual(cfg.providers[0].visionRouting, { 'glm-5.3': { strategy: 'reroute', target: 'glm-5.3-flash' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig loads the shipped config.example.yaml', () => {
  // The example must be valid as-is（含 visionRouting 示例条目）。
  const dir = mkdtempSync(join(tmpdir(), 'mgw-cfg-'));
  try {
    const example = readFileSync(new URL('../config/config.example.yaml', import.meta.url), 'utf8');
    writeFileSync(join(dir, 'config.yaml'), example);
    const cfg = loadConfig(dir);
    assert.ok(cfg.providers.length >= 1);
    assert.deepEqual(cfg.providers[0].visionRouting, {
      'glm-5.3': { strategy: 'reroute', target: 'glm-5.3-flash', uncertain: 'consumed' },
    });
    assert.deepEqual(cfg.providers[0].modelDefs['glm-5.3-flash'], ['text', 'image']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validateConfig: gateway.timeouts / gateway.circuit 缺省默认（issue #3）', () => {
  const cfg = validateConfig(structuredClone(VALID));
  assert.deepEqual(cfg.gateway.timeouts, { requestSec: 120, streamSec: 300 });
  assert.deepEqual(cfg.gateway.circuit, { enabled: true, failureThreshold: 3, cooldownSec: 120 });
});

test('validateConfig: gateway.timeouts / gateway.circuit 覆盖透传与非法值拒绝（issue #3）', () => {
  const raw = structuredClone(VALID);
  raw.gateway.timeouts = { requestSec: 60, streamSec: 600 };
  raw.gateway.circuit = { enabled: false, failureThreshold: 5, cooldownSec: 30 };
  const cfg = validateConfig(raw);
  assert.deepEqual(cfg.gateway.timeouts, { requestSec: 60, streamSec: 600 });
  assert.deepEqual(cfg.gateway.circuit, { enabled: false, failureThreshold: 5, cooldownSec: 30 });

  for (const [mutate, msg] of [
    [(r) => { r.gateway.timeouts = { requestSec: 0 }; }, 'requestSec must be positive'],
    [(r) => { r.gateway.circuit = { failureThreshold: 0 }; }, 'failureThreshold integer >= 1'],
    [(r) => { r.gateway.circuit = { cooldownSec: -1 }; }, 'cooldownSec positive'],
    [(r) => { r.gateway.circuit = { enabled: 'yes' }; }, 'enabled boolean'],
  ]) {
    const bad = structuredClone(VALID);
    mutate(bad);
    assert.throws(() => validateConfig(bad), ConfigError, msg);
  }
});

test('validateConfig: anthropicBaseUrl optional passthrough base (trailing slash trimmed; /v1/messages rejected)', () => {
  const ok = structuredClone(VALID);
  ok.providers[0].anthropicBaseUrl = 'https://open.bigmodel.cn/api/anthropic/';
  assert.equal(validateConfig(ok).providers[0].anthropicBaseUrl, 'https://open.bigmodel.cn/api/anthropic');
  assert.equal(validateConfig(structuredClone(VALID)).providers[0].anthropicBaseUrl, null);
  for (const bad of ['ftp://x', 'https://x/api/anthropic/v1/messages', 42]) {
    const cfg = structuredClone(VALID);
    cfg.providers[0].anthropicBaseUrl = bad;
    assert.throws(() => validateConfig(cfg), /anthropicBaseUrl/);
  }
});
