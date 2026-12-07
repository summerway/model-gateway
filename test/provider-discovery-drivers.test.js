// Discovery capability driver unit tests (MG90).
//
// Validates the four provider discovery.js modules against their manifests
// and the frozen FAMILIES definitions in model-guard.js, plus the exact
// detectRetired semantics extracted from it. loadDiscoveryDriver / registry
// wiring is owned by the parallel card (MG89) and is intentionally not
// imported here.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as glmDiscovery from '../src/providers/glm/discovery.js';
import glmManifest from '../src/providers/glm/manifest.js';
import * as deepseekDiscovery from '../src/providers/deepseek/discovery.js';
import deepseekManifest from '../src/providers/deepseek/manifest.js';
import * as codexDiscovery from '../src/providers/codex/discovery.js';
import codexManifest from '../src/providers/codex/manifest.js';
import * as claudeDiscovery from '../src/providers/claude/discovery.js';
import claudeManifest from '../src/providers/claude/manifest.js';
import { FAMILIES } from '../src/ops/jobs/model-guard.js';

const DRIVERS = [
  { name: 'glm', mod: glmDiscovery, manifest: glmManifest, famKey: 'glm' },
  { name: 'deepseek', mod: deepseekDiscovery, manifest: deepseekManifest, famKey: 'deepseek' },
  { name: 'codex', mod: codexDiscovery, manifest: codexManifest, famKey: 'gpt' },
  { name: 'claude', mod: claudeDiscovery, manifest: claudeManifest, famKey: 'claude' },
];

test('discovery drivers: family and retireStrategy match manifest.capabilities.discovery', () => {
  for (const { name, mod, manifest } of DRIVERS) {
    assert.equal(mod.family, manifest.capabilities.discovery.family, `${name} family`);
    assert.equal(mod.retireStrategy, manifest.capabilities.discovery.retireStrategy, `${name} retireStrategy`);
    assert.equal(typeof mod.detectRetired, 'function', `${name} detectRetired is a function`);
  }
});

test('discovery drivers: familyDef is deeply frozen and matches FAMILIES exactly', () => {
  for (const { name, mod, famKey } of DRIVERS) {
    const def = mod.familyDef;
    assert.ok(Object.isFrozen(def), `${name} familyDef frozen`);
    for (const key of Object.keys(def)) {
      const v = def[key];
      if (Array.isArray(v) || (v !== null && typeof v === 'object' && !(v instanceof RegExp))) {
        assert.ok(Object.isFrozen(v), `${name} familyDef.${key} frozen`);
      }
    }
    assert.deepEqual(def, FAMILIES[famKey], `${name} familyDef matches FAMILIES.${famKey}`);
  }
});

// ── glm detectRetired (1-token probe semantics from model-guard L318-L350) ──

function recorder() {
  const recorded = [];
  return { recorded, record: (type, data) => recorded.push({ type, data }) };
}

const GLM_PROVIDER = {
  id: 'glm-main',
  baseUrl: 'https://api.z.ai/v1/chat/completions',
  apiKeyRef: 'env:TEST_GLM_KEY',
  models: ['glm-4.7', 'glm-4.7-flash', 'glm-5.3-air'],
};

function resp(status, body) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

test('glm detectRetired: 400/404/410/503 mark retired; 429/500 ignored', async () => {
  const statuses = { 'glm-4.7': 400, 'glm-4.7-flash': 404, 'glm-5.3': 503 };
  const retired = await glmDiscovery.detectRetired({
    provider: { ...GLM_PROVIDER, models: [...Object.keys(statuses), 'glm-4.6', 'glm-4.5', 'glm-4.4'] },
    fetchImpl: async (url, opts) => {
      const model = JSON.parse(opts.body).model;
      if (model in statuses) return resp(statuses[model], {});
      if (model === 'glm-4.6') return resp(429, {});
      if (model === 'glm-4.5') return resp(500, {});
      return resp(502, {}); // glm-4.4: other 5xx also ignored
    },
    resolveRef: () => 'sk-glm',
  });
  assert.deepEqual(retired, [
    { family: 'glm', model: 'glm-4.7', providerId: 'glm-main', evidence: 'probe HTTP 400' },
    { family: 'glm', model: 'glm-4.7-flash', providerId: 'glm-main', evidence: 'probe HTTP 404' },
    { family: 'glm', model: 'glm-5.3', providerId: 'glm-main', evidence: 'probe HTTP 503' },
  ]);
});

test('glm detectRetired: silent remap marks retired and records model_guard_retired event', async () => {
  const events = recorder();
  const retired = await glmDiscovery.detectRetired({
    provider: { ...GLM_PROVIDER, models: ['glm-4.7', 'glm-4.8'] },
    fetchImpl: async (url, opts) => {
      const model = JSON.parse(opts.body).model;
      return resp(200, model === 'glm-4.7' ? { model: 'glm-5.3-flash' } : { model: 'glm-4.8' });
    },
    resolveRef: () => 'sk-glm',
    events,
  });
  assert.deepEqual(retired, [
    { family: 'glm', model: 'glm-4.7', providerId: 'glm-main', evidence: 'silently remapped to glm-5.3-flash' },
  ]);
  assert.deepEqual(events.recorded, [
    { type: 'model_guard_retired', data: { family: 'glm', model: 'glm-4.7', served: 'glm-5.3-flash' } },
  ]);
});

test('glm detectRetired: served === mid kept; body without model field falls back to mid', async () => {
  const retired = await glmDiscovery.detectRetired({
    provider: { ...GLM_PROVIDER, models: ['glm-4.7', 'glm-4.8'] },
    fetchImpl: async () => resp(200, { other: true }),
    resolveRef: () => 'sk-glm',
  });
  assert.deepEqual(retired, []); // json?.model ?? mid → served === mid
});

test('glm detectRetired: skip set honored for bare id and family-qualified id', async () => {
  const probed = [];
  const retired = await glmDiscovery.detectRetired({
    provider: { ...GLM_PROVIDER, models: ['glm-4.7', 'glm-4.7-flash', 'glm-4.8'] },
    fetchImpl: async (url, opts) => {
      const model = JSON.parse(opts.body).model;
      probed.push(model);
      return resp(400, {}); // every actually-probed model would be retired
    },
    resolveRef: () => 'sk-glm',
    skip: new Set(['glm-4.7', 'glm/glm-4.7-flash']),
  });
  // 'glm-4.7' (bare) and 'glm-4.7-flash' (qualified) are skipped; only glm-4.8 probed
  assert.deepEqual(probed, ['glm-4.8']);
  assert.deepEqual(retired, [
    { family: 'glm', model: 'glm-4.8', providerId: 'glm-main', evidence: 'probe HTTP 400' },
  ]);
});

test('glm detectRetired: missing apiKey returns [] without probing', async () => {
  let calls = 0;
  const retired = await glmDiscovery.detectRetired({
    provider: GLM_PROVIDER,
    fetchImpl: async () => { calls++; return resp(200, {}); },
    resolveRef: () => undefined,
  });
  assert.deepEqual(retired, []);
  assert.equal(calls, 0);
});

test('glm detectRetired: non-glm and untracked-variant models are never probed', async () => {
  const probed = [];
  const retired = await glmDiscovery.detectRetired({
    provider: {
      ...GLM_PROVIDER,
      models: ['gpt-5.2', 'deepseek-v4-pro', 'claude-opus-5-2', 'glm-5.3-air', 'glm-flash'],
    },
    fetchImpl: async (url, opts) => { probed.push(JSON.parse(opts.body).model); return resp(400, {}); },
    resolveRef: () => 'sk-glm',
  });
  // gpt/deepseek/claude cross-family ids, 'glm-5.3-air' (untracked variant),
  // and evergreen 'glm-flash' (no version) all fail classifyModel
  assert.deepEqual(probed, []);
  assert.deepEqual(retired, []);
});

test('glm detectRetired: network error on one model does not abort the rest', async () => {
  const retired = await glmDiscovery.detectRetired({
    provider: { ...GLM_PROVIDER, models: ['glm-4.7', 'glm-4.8'] },
    fetchImpl: async (url, opts) => {
      if (JSON.parse(opts.body).model === 'glm-4.7') throw new Error('ECONNRESET');
      return resp(200, { model: 'glm-4.8' });
    },
    resolveRef: () => 'sk-glm',
  });
  assert.deepEqual(retired, []); // glm-4.7 network error skipped; glm-4.8 intact
});

// ── deepseek detectRetired (official /models list is authoritative, model-guard L289-L315) ──

const DS_PROVIDER = {
  id: 'deepseek',
  baseUrl: 'https://api.deepseek.com/v1/chat/completions',
  apiKeyRef: 'env:TEST_DS_KEY',
  models: ['deepseek-v4-pro', 'deepseek-flash', 'deepseek-chat'],
};

function modelsResponse(ids) {
  return { status: 200, ok: true, json: async () => ({ data: ids.map((id) => ({ id })) }) };
}

test('deepseek detectRetired: only a valid HTTP 200 model list is retirement evidence', async () => {
  const probe = (body) => deepseekDiscovery.detectRetired({
    provider: DS_PROVIDER,
    universe: { deepseek: {} },
    fetchImpl: async () => resp(200, body),
    resolveRef: () => 'sk-ds',
  });
  for (const body of [{ error: 'temporarily unavailable' }, { data: [{ name: 'missing-id' }] }, { data: [{ id: '  ' }] }]) {
    assert.deepEqual(await probe(body), []);
  }
  const retired = await probe({ data: [{ id: 'deepseek-v4-pro' }] });
  assert.deepEqual(retired.map(({ model }) => model), ['deepseek-flash', 'deepseek-chat']);
});

test('deepseek detectRetired: absent ids retired (evergreen included), present kept; hits /models with Bearer', async () => {
  const seen = [];
  const retired = await deepseekDiscovery.detectRetired({
    provider: DS_PROVIDER,
    universe: { deepseek: {} },
    fetchImpl: async (url, opts) => {
      seen.push({ url, auth: opts.headers.authorization });
      return modelsResponse(['deepseek-flash', 'deepseek-v4-pro']);
    },
    resolveRef: () => 'sk-ds',
  });
  // single GET per provider against the derived /models URL
  assert.deepEqual(seen, [{ url: 'https://api.deepseek.com/v1/models', auth: 'Bearer sk-ds' }]);
  // 'deepseek-chat' absent; evergreen 'deepseek-flash' compared despite classifying to null
  assert.deepEqual(retired, [
    { family: 'deepseek', model: 'deepseek-chat', providerId: 'deepseek', evidence: 'absent from official /models (https://api.deepseek.com/v1/models)' },
  ]);
});

test('deepseek detectRetired: skip set honored for bare id and family-qualified id', async () => {
  const retired = await deepseekDiscovery.detectRetired({
    provider: DS_PROVIDER,
    universe: { deepseek: {} },
    fetchImpl: async () => modelsResponse([]), // everything absent
    resolveRef: () => 'sk-ds',
    skip: new Set(['deepseek-v4-pro', 'deepseek/deepseek-flash']),
  });
  assert.deepEqual(retired, [
    { family: 'deepseek', model: 'deepseek-chat', providerId: 'deepseek', evidence: 'absent from official /models (https://api.deepseek.com/v1/models)' },
  ]);
});

test('deepseek detectRetired: non-200, network failure, and bad JSON all return []', async () => {
  const cases = [
    async () => ({ status: 401, ok: false, json: async () => ({}) }),
    async () => { throw new Error('ENOTFOUND'); },
    async () => ({ status: 200, ok: true, json: () => Promise.reject(new Error('bad json')) }),
  ];
  for (const fetchImpl of cases) {
    const retired = await deepseekDiscovery.detectRetired({
      provider: DS_PROVIDER,
      universe: { deepseek: {} },
      fetchImpl,
      resolveRef: () => 'sk-ds',
    });
    assert.deepEqual(retired, []);
  }
  // (the third case covers the JSON parse error path: resp.json rejects)
});

test('deepseek detectRetired: missing apiKey returns [] without fetching', async () => {
  let calls = 0;
  const retired = await deepseekDiscovery.detectRetired({
    provider: DS_PROVIDER,
    universe: { deepseek: {} },
    fetchImpl: async () => { calls++; return modelsResponse([]); },
    resolveRef: () => null,
  });
  assert.deepEqual(retired, []);
  assert.equal(calls, 0);
});

test('deepseek detectRetired: universe without deepseek key returns []; empty catalog returns []', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return modelsResponse([]); };
  // universe omitted (undefined) → detection proceeds: all deployed ids absent
  const noUniverse = await deepseekDiscovery.detectRetired({
    provider: DS_PROVIDER,
    fetchImpl,
    resolveRef: () => 'sk-ds',
  });
  assert.deepEqual(noUniverse, DS_PROVIDER.models.map((m) => ({
    family: 'deepseek', model: m, providerId: 'deepseek',
    evidence: 'absent from official /models (https://api.deepseek.com/v1/models)',
  })));
  assert.equal(calls, 1);
  // universe supplied without a 'deepseek' key → [] without fetching
  for (const universe of [{}, { glm: {}, gpt: {} }]) {
    const retired = await deepseekDiscovery.detectRetired({
      provider: DS_PROVIDER,
      universe,
      fetchImpl,
      resolveRef: () => 'sk-ds',
    });
    assert.deepEqual(retired, [], `universe=${JSON.stringify(universe)}`);
  }
  assert.equal(calls, 1); // still only the universe-less run fetched
  const empty = await deepseekDiscovery.detectRetired({
    provider: { ...DS_PROVIDER, models: [] },
    universe: { deepseek: {} },
    fetchImpl,
    resolveRef: () => 'sk-ds',
  });
  assert.deepEqual(empty, []);
  assert.equal(calls, 1); // empty deployed catalog never fetches
});

test('codex and claude detectRetired: always [] without touching fetchImpl', async () => {
  const never = async () => { throw new Error('fetchImpl must not be called'); };
  for (const mod of [codexDiscovery, claudeDiscovery]) {
    for (const args of [undefined, {}, { provider: { id: 'x', models: ['gpt-5.2'] }, fetchImpl: never, resolveRef: () => 'k', skip: new Set() }]) {
      const retired = await mod.detectRetired(args);
      assert.deepEqual(retired, []);
    }
  }
});
