// config-schema.test.js — MG9：schema 与 validateConfig 不漂移；example 通过；未知键被发现。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseYaml } from '../src/yaml.js';
import { validateConfig } from '../src/config.js';
import { loadConfigSchema, validateSchema, declaredModels, lookupModelsDev } from '../src/config-schema.js';

const schema = loadConfigSchema();
const example = parseYaml(readFileSync(new URL('../config/config.example.yaml', import.meta.url), 'utf8'));

test('config.example.yaml 通过 schema 与 validateConfig', () => {
  assert.deepEqual(validateSchema(schema, example), []);
  assert.doesNotThrow(() => validateConfig(example));
});

test('probe schema defaults match runtime and authBackoffSec accepts integers of at least 60', () => {
  const raw = structuredClone(example);
  raw.jobs.probe = {};
  const defaults = validateConfig(raw).jobs.probe;
  const properties = schema.properties.jobs.properties.probe.properties;
  for (const key of ['intervalSec', 'cacheTtlSec', 'backoffMaxSec', 'authBackoffSec']) {
    assert.equal(defaults[key], properties[key].default, key);
  }
  raw.jobs.probe.authBackoffSec = 60;
  assert.deepEqual(validateSchema(schema, raw), []);
  assert.equal(validateConfig(raw).jobs.probe.authBackoffSec, 60);
  for (const value of [59, 60.5]) {
    raw.jobs.probe.authBackoffSec = value;
    assert.ok(validateSchema(schema, raw).some(error => error.startsWith('$.jobs.probe.authBackoffSec:')));
  }
});

test('schema 顶层键 = validateConfig 非投影顶层键（防白名单与 schema 漂移）', () => {
  const runtimeOnly = new Set(['source', 'allProviders', 'claude', 'embeddings', 'imageGeneration', 'codexResetForecast']);
  const out = Object.keys(validateConfig(example)).filter(k => !runtimeOnly.has(k)).sort();
  assert.deepEqual(Object.keys(schema.properties).sort(), out);
});

test('schema rejects old disk keys and runtime-only fields', () => {
  const raw = structuredClone(example);
  const sections = ['claude', 'embeddings', 'imageGeneration', 'codexResetForecast', 'allProviders'];
  for (const section of sections) raw[section] = {};
  const legacyActivation = ['model', 'codexModel', 'claudeModel', 'claudeCliTimeoutSec',
    'claudeTokenRefreshMarginSec', 'geminiModel', 'geminiCliTimeoutSec'];
  for (const key of legacyActivation) raw.jobs.activate[key] = 'old';
  raw.providers[0].type = 'glm';
  raw.providers[0].role = 'routable';
  raw.providers[0].monitor = false;
  const errors = validateSchema(schema, raw);
  for (const path of [...sections.map(key => `$.${key}`), ...legacyActivation.map(key => `$.jobs.activate.${key}`),
    '$.providers[0].type', '$.providers[0].role', '$.providers[0].monitor']) {
    assert.ok(errors.some(error => error.startsWith(`${path}:`)), path);
  }
});

test('未知键、错误类型、非 env 引用都会报出路径', () => {
  const bad = structuredClone(example);
  bad.jobs.activate.modle = 'typo';
  bad.newSection = {};
  bad.providers[0].apiKeyRef = 'sk-literal';
  bad.gateway.port = '8080';
  bad.gateway.imageByteBudgetMb = 3.5;
  const errors = validateSchema(schema, bad);
  for (const path of ['$.jobs.activate.modle', '$.newSection', '$.providers[0].apiKeyRef', '$.gateway.port', '$.gateway.imageByteBudgetMb']) {
    assert.ok(errors.some((e) => e.startsWith(path)), `missing error for ${path}: ${errors.join(' | ')}`);
  }
});

test('topology schema validates metadata shapes and detects unknown nested keys', () => {
  const raw = structuredClone(example);
  raw.topology = {
    appGroups: [{ id: 'knowledge', label: '知识应用', icon: 'knowledge', apps: ['kb-service'] }],
    collectors: [{ id: 'sync', label: '本地采集' }],
    directConnections: [{ app: 'claude-code', device: 'mac', providerId: 'claude', collectorId: 'sync' }],
  };
  assert.deepEqual(validateSchema(schema, raw), []);
  raw.topology.appGroups[0].apiKey = 'env:SHOULD_NOT_EXIST';
  raw.topology.directConnections[0].device = 'invalid device';
  raw.topology.collectors[0].label = '';
  const errors = validateSchema(schema, raw);
  for (const path of ['$.topology.appGroups[0].apiKey', '$.topology.directConnections[0].device', '$.topology.collectors[0].label']) {
    assert.ok(errors.some((e) => e.startsWith(path)), errors.join(' | '));
  }
});

test('declaredModels covers provider models, activation and images', () => {
  const raw = structuredClone(example);
  const codex = raw.providers.find(p => p.driver === 'codex');
  codex.endpoints = { images: { model: 'gpt-image-2' } };
  codex.activation = { model: 'auto', fallbackModel: 'codex-fallback' };
  raw.providers.push({
    id: 'claude', driver: 'claude', enabled: false, models: ['claude-haiku-5-5'],
    activation: { model: 'claude-activation', fallbackModel: 'auto' },
  });
  raw.providers.push({ id: 'gemini', driver: 'gemini', activation: { model: 'gemini-cli-id', fallbackModel: 'gemini-cli-fallback' } });
  const models = declaredModels(raw);
  for (const m of ['glm-5.3', 'gpt-6-sol', 'text-embedding-v4', 'claude-haiku-5-5', 'gpt-image-2', 'codex-fallback', 'claude-activation']) {
    assert.ok(models.includes(m), m);
  }
  for (const model of ['auto', 'gemini-cli-id', 'gemini-cli-fallback']) assert.ok(!models.includes(model), model);
});

test('schema accepts provider activation fallbackModel', () => {
  const raw = structuredClone(example);
  raw.providers.find(p => p.driver === 'glm').activation = { model: 'auto', fallbackModel: 'glm-5.3-flash' };
  assert.deepEqual(validateSchema(schema, raw), []);
});

test('lookupModelsDev：任意 provider 精确命中（不依赖 type 字段），格式差异给候选', () => {
  const api = {
    zai: { models: { 'glm-5.3': {} } },
    openai: { models: { 'gpt-6-sol': {}, 'gpt-image-2': { type: 'image' } } },
    cortecs: { models: { 'claude-haiku-5.5': {} } },
  };
  const r = lookupModelsDev(api, ['glm-5.3', 'gpt-6-sol', 'claude-haiku-5-5', 'text-embedding-v4']);
  assert.deepEqual(r.found, ['glm-5.3', 'gpt-6-sol']);
  assert.deepEqual(r.missing, [
    { id: 'claude-haiku-5-5', similar: ['cortecs:claude-haiku-5.5'] },
    { id: 'text-embedding-v4', similar: [] },
  ]);
});
