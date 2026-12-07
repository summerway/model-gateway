// Transport capability driver unit tests (MG92).
//
// Validates the five provider transport.js modules against their manifests,
// the frozen OpenAI-compatible streaming usage semantics (router.js
// injectUsageFlag), the codex oauth runtime delegation, and the dashscope
// embeddings delegation. Registry wiring (loadTransportDriver /
// validateTransportModule) comes from MG89.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTransportDriver } from '../src/providers/index.js';
import * as openaiTransport from '../src/providers/openai/transport.js';
import * as deepseekTransport from '../src/providers/deepseek/transport.js';
import * as glmTransport from '../src/providers/glm/transport.js';
import * as codexTransport from '../src/providers/codex/transport.js';
import * as dashscopeTransport from '../src/providers/dashscope/transport.js';
import openaiManifest from '../src/providers/openai/manifest.js';
import deepseekManifest from '../src/providers/deepseek/manifest.js';
import glmManifest from '../src/providers/glm/manifest.js';
import codexManifest from '../src/providers/codex/manifest.js';
import dashscopeManifest from '../src/providers/dashscope/manifest.js';
import { createOpenAiCompatTransport } from '../src/providers/shared/openai-compat-transport.js';

const here = dirname(fileURLToPath(import.meta.url));

const DRIVERS = [
  { name: 'glm', mod: glmTransport, manifest: glmManifest },
  { name: 'deepseek', mod: deepseekTransport, manifest: deepseekManifest },
  { name: 'openai', mod: openaiTransport, manifest: openaiManifest },
  { name: 'codex', mod: codexTransport, manifest: codexManifest },
  { name: 'dashscope', mod: dashscopeTransport, manifest: dashscopeManifest },
];

test('transport drivers: endpoints/auth/supportsEndpoint match manifest.capabilities.transport', async () => {
  for (const { name, mod, manifest } of DRIVERS) {
    const transport = manifest.capabilities.transport;
    assert.deepEqual(mod.endpoints, transport.endpoints, `${name} endpoints`);
    assert.ok(Object.isFrozen(mod.endpoints), `${name} endpoints frozen`);
    assert.equal(mod.auth, transport.auth, `${name} auth`);
    for (const endpoint of transport.endpoints) {
      assert.equal(mod.supportsEndpoint(endpoint), true, `${name} supportsEndpoint(${endpoint})`);
    }
    assert.equal(mod.supportsEndpoint('nope'), false, `${name} supportsEndpoint(nope)`);
    assert.equal(typeof mod.prepareChatBody, 'function', `${name} prepareChatBody`);
  }
});

test('transport drivers load via loadTransportDriver and expose the same surface', async () => {
  for (const { name, mod } of DRIVERS) {
    const loaded = await loadTransportDriver(name);
    assert.ok(loaded && typeof loaded === 'object', `${name} loads via loadTransportDriver`);
    assert.equal(loaded.endpoints, mod.endpoints, `${name} loader endpoints identity`);
    assert.equal(loaded.auth, mod.auth, `${name} loader auth identity`);
    assert.equal(loaded.supportsEndpoint, mod.supportsEndpoint, `${name} loader supportsEndpoint identity`);
    assert.equal(loaded.prepareChatBody, mod.prepareChatBody, `${name} loader prepareChatBody identity`);
  }
});

test('claude/gemini resolve null with no transport.js on disk', async () => {
  for (const name of ['claude', 'gemini']) {
    assert.equal(await loadTransportDriver(name), null, `${name} transport disabled`);
    assert.equal(existsSync(join(here, `../src/providers/${name}/transport.js`)), false,
      `src/providers/${name}/transport.js must not exist on disk`);
  }
});

// ── prepareChatBody: frozen router.js:776-781 streaming usage semantics ─────

test('openai/deepseek inject stream_options.include_usage only when body.stream === true', () => {
  for (const { name, mod } of DRIVERS.filter(({ name }) => name === 'openai' || name === 'deepseek')) {
    const streamed = { model: 'm', stream: true, messages: [] };
    const injected = mod.prepareChatBody(streamed);
    assert.deepEqual(injected, { model: 'm', stream: true, messages: [], stream_options: { include_usage: true } },
      `${name} injects include_usage for streaming requests`);
    assert.notEqual(injected, streamed, `${name} returns a new body object`);

    const preserving = mod.prepareChatBody({ stream: true, stream_options: { foo: 1 } });
    assert.deepEqual(preserving.stream_options, { foo: 1, include_usage: true },
      `${name} preserves existing stream_options keys`);

    assert.equal(mod.prepareChatBody({ stream: false, messages: [] }).stream_options, undefined,
      `${name} passes through unchanged when stream is false`);
    const unstreamed = { model: 'm', messages: [] };
    assert.equal(mod.prepareChatBody(unstreamed), unstreamed, `${name} passes the same object when stream is missing`);
    assert.equal(mod.prepareChatBody(null), null, `${name} passes null through`);
    assert.equal(mod.prepareChatBody(undefined), undefined, `${name} passes undefined through`);
  }
});

test('glm/codex/dashscope pass the body through unchanged even when body.stream === true', () => {
  for (const { name, mod } of DRIVERS.filter(({ name }) => ['glm', 'codex', 'dashscope'].includes(name))) {
    const streamed = { model: 'm', stream: true, messages: [] };
    assert.equal(mod.prepareChatBody(streamed), streamed, `${name} returns the body unchanged for streaming requests`);
    assert.equal('stream_options' in mod.prepareChatBody(streamed), false, `${name} never injects stream_options`);
    const body = { model: 'm', messages: [] };
    assert.equal(mod.prepareChatBody(body), body, `${name} passes non-streaming body unchanged`);
    assert.equal(mod.prepareChatBody(null), null, `${name} passes null through`);
    assert.equal(mod.prepareChatBody(undefined), undefined, `${name} passes undefined through`);
  }
});

// ── codex createRuntime delegation ──────────────────────────────────────────

test('codex createRuntime returns a full codex provider runtime on an isolated secretsDir', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mg92-codex-'));
  try {
    const fetchImpl = async () => { throw new Error('never called'); };
    const runtime = codexTransport.createRuntime({
      secretsDir: dir,
      provider: {
        models: ['gpt-6-sol', 'gpt-6-luna'],
        baseUrl: 'https://chatgpt.example/backend-api/codex',
        originator: 'mg92-test',
      },
      fetchImpl,
    });
    for (const name of ['init', 'healthy', 'status', 'chatCompletions', 'responses', 'images']) {
      assert.equal(typeof runtime[name], 'function', `codex runtime exports ${name}`);
    }
    assert.equal(runtime.id, 'codex');
    assert.deepEqual(runtime.models, ['gpt-6-sol', 'gpt-6-luna']);
    const status = runtime.status();
    assert.equal(status.id, 'codex');
    assert.equal(typeof status.healthy, 'boolean');
    assert.equal(runtime.healthy(), false, 'uninitialized runtime with empty secretsDir is unhealthy');

    // minimal provider entry: no baseUrl, no originator — must not throw
    const minimal = codexTransport.createRuntime({ secretsDir: dir, provider: { models: [] } });
    assert.deepEqual(minimal.models, []);

    // default export mirrors the named surface
    assert.equal(codexTransport.default.createRuntime, codexTransport.createRuntime);
    assert.equal(codexTransport.default.prepareChatBody, codexTransport.prepareChatBody);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── dashscope embeddings delegation ─────────────────────────────────────────

test('dashscope is an embeddings-only transport delegating to gateway embeddings helpers', () => {
  const mod = dashscopeTransport;
  assert.equal(mod.kind, 'embeddings', 'dashscope kind is embeddings');
  assert.equal(mod.supportsEndpoint('embeddings'), true);
  assert.equal(mod.supportsEndpoint('chat'), false);
  assert.equal(mod.supportsEndpoint('responses'), false);
  assert.equal(typeof mod.prepareChatBody, 'function');
  const body = { model: 'text-embedding-v4', stream: true };
  assert.equal(mod.prepareChatBody(body), body, 'prepareChatBody passes embeddings bodies through');

  // delegated parseEmbeddingsRequest keeps its exact gateway semantics
  const models = ['text-embedding-v4'];
  const parsed = mod.parseEmbeddingsRequest({ model: 'text-embedding-v4', input: ['hello'] }, { models });
  assert.deepEqual(parsed, {
    model: 'text-embedding-v4', input: ['hello'],
    dimensions: null, encodingFormat: 'float', textType: 'document',
  });
  assert.ok(mod.parseEmbeddingsRequest({ model: 'other', input: ['x'] }, { models }).error.includes('not served'));
  assert.equal(typeof mod.embed, 'function', 'dashscope delegates embed');
  assert.equal(mod.DASHSCOPE_BATCH, 10, 'dashscope re-exports the batch size');
  assert.equal(typeof mod.floatsToBase64, 'function', 'dashscope re-exports floatsToBase64');

  assert.equal(mod.default.parseEmbeddingsRequest, mod.parseEmbeddingsRequest);
  assert.equal(mod.default.embed, mod.embed);
  assert.equal(mod.default.kind, 'embeddings');
});

// ── shared factory & default exports ────────────────────────────────────────

test('createOpenAiCompatTransport defaults to a non-injecting apiKey surface', () => {
  const surface = createOpenAiCompatTransport();
  assert.deepEqual(surface.endpoints, ['chat', 'anthropic']);
  assert.equal(surface.auth, 'apiKey');
  assert.equal(surface.supportsEndpoint('chat'), true);
  assert.equal(surface.supportsEndpoint('anthropic'), true);
  assert.equal(surface.supportsEndpoint('responses'), false);
  assert.deepEqual(surface.prepareChatBody({ stream: true }), { stream: true }, 'default never injects');
  assert.ok(Object.isFrozen(surface));
  assert.ok(Object.isFrozen(surface.endpoints));
});

test('openai-compatible drivers default-export their frozen surface', () => {
  for (const { name, mod } of DRIVERS.filter(({ name }) => name !== 'codex' && name !== 'dashscope')) {
    assert.equal(mod.default.endpoints, mod.endpoints, `${name} default export endpoints identity`);
    assert.equal(mod.default.auth, mod.auth, `${name} default export auth identity`);
    assert.equal(mod.default.supportsEndpoint, mod.supportsEndpoint, `${name} default export supportsEndpoint identity`);
    assert.equal(mod.default.prepareChatBody, mod.prepareChatBody, `${name} default export prepareChatBody identity`);
    assert.ok(Object.isFrozen(mod.default), `${name} default export frozen`);
  }
});
