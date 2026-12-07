import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig } from '../src/config.js';
import { migrateConfig, transformLegacyConfig } from '../scripts/config-migrate.js';

const gateway = { keys: ['env:MIGRATION_GATEWAY_KEY'] };
const codex = { id: 'codex', type: 'codex', models: ['gpt-6-luna'] };
const cli = fileURLToPath(new URL('../scripts/config-migrate.js', import.meta.url));

test('legacy codexUsage enables the Gemini provider and preserves its activation settings', t => {
  const dir = tempDir(t);
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({
    gateway, providers: [codex], codexUsage: { enabled: true, apiKeyRef: 'env:OBSERVED' },
    jobs: { activate: { geminiModel: 'gemini-flash', geminiCliTimeoutSec: 45 } },
  }));
  const { migrated } = migrateConfig(path);
  assert.deepEqual(migrated.providers.find(provider => provider.driver === 'gemini'), {
    id: 'gemini', driver: 'gemini', displayName: 'Gemini',
    activation: { model: 'gemini-flash', cliTimeoutSec: 45 },
  });
  const { jobs } = loadConfig(dir);
  assert.equal(jobs.activate.geminiModel, 'gemini-flash');
  assert.equal(jobs.activate.geminiCliTimeoutSec, 45);
});

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mg-unified-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('transform is pure and transfers each legacy setting to its provider', () => {
  const raw = {
    gateway,
    providers: [
      { id: 'ds', type: 'openai', baseUrl: 'https://API.DeepSeek.Com/chat/completions', apiKeyRef: 'env:DS', models: ['deepseek-v4-pro'] },
      { id: 'glm1', type: 'glm', baseUrl: 'https://glm.example/chat/completions', apiKeyRef: 'env:GLM1', models: ['m1'] },
      { id: 'glm2', type: 'glm', baseUrl: 'https://glm.example/chat/completions', apiKeyRef: 'env:GLM2', models: ['m1'], activation: { model: 'm1' } },
      codex,
      { ...codex, id: 'codex-backup' },
    ],
    claude: { credentialFile: '/credentials.json', sessionDir: '/sessions', models: ['claude-haiku-5-5'] },
    embeddings: { type: 'dashscope', apiKeyRef: 'env:DASH', workspaceIdRef: 'env:SPACE', models: ['embedding'],
      defaultDimensions: 1024, balanceAccessKeyIdRef: 'env:BSS_ID', balanceAccessKeySecretRef: 'env:BSS_SECRET' },
    imageGeneration: { provider: 'codex-backup', model: 'gpt-image-2' },
    codexResetForecast: { enabled: false, intervalSec: 300 },
    observedUsage: { enabled: true, apiKeyRef: 'env:OBSERVED' },
    jobs: { activate: { delaySec: 65, model: 'm1', codexModel: 'gpt-6-luna', claudeModel: 'claude-haiku-5-5',
      claudeCliTimeoutSec: 120, claudeTokenRefreshMarginSec: 0, geminiModel: 'agy-model', geminiCliTimeoutSec: 80 } },
  };
  const before = structuredClone(raw);
  const { migrated, notices } = transformLegacyConfig(raw);
  assert.deepEqual(raw, before);
  assert.deepEqual(migrated.providers.map(p => p.driver), ['deepseek', 'glm', 'glm', 'codex', 'codex', 'claude', 'dashscope', 'gemini']);
  assert.ok(migrated.providers.every(p => !Object.hasOwn(p, 'type')));
  for (const key of ['claude', 'embeddings', 'imageGeneration', 'codexResetForecast']) assert.ok(!Object.hasOwn(migrated, key));
  assert.deepEqual(migrated.jobs.activate, { delaySec: 65 });
  const byId = Object.fromEntries(migrated.providers.map(p => [p.id, p]));
  for (const id of ['glm1', 'glm2']) assert.deepEqual(byId[id].activation, { model: 'm1' });
  for (const id of ['codex', 'codex-backup']) assert.deepEqual(byId[id].activation, { model: 'gpt-6-luna' });
  assert.deepEqual(byId.claude.activation, { model: 'claude-haiku-5-5', cliTimeoutSec: 120, tokenRefreshMarginSec: 0 });
  assert.deepEqual(byId.dashscope.endpoints, { embeddings: { defaultDimensions: 1024 } });
  assert.deepEqual(byId.dashscope.quota, { balanceAccessKeyIdRef: 'env:BSS_ID', balanceAccessKeySecretRef: 'env:BSS_SECRET' });
  assert.deepEqual(byId['codex-backup'].endpoints, { images: { model: 'gpt-image-2' } });
  assert.equal(byId.codex.endpoints, undefined);
  assert.deepEqual(byId.codex.addons, { resetForecast: raw.codexResetForecast });
  assert.equal(byId.gemini.displayName, 'Gemini');
  assert.deepEqual(byId.gemini.activation, { model: 'agy-model', cliTimeoutSec: 80 });
  assert.ok(!Object.hasOwn(byId.gemini, 'plan'));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /Gemini.*plan.*Ultra.*Pro/);
});

test('YAML dry-run writes nothing; real migration backs up source and loads promoted DeepSeek', t => {
  const dir = tempDir(t);
  const source = join(dir, 'config.yml');
  const yaml = [
    '# keep this in the backup', 'gateway:', '  keys:', '    - env:MIGRATION_GATEWAY_KEY',
    'providers:', '  - id: ds', '    type: openai', '    baseUrl: https://API.DEEPSEEK.COM/chat/completions',
    '    apiKeyRef: env:DS', '    models:', '      - deepseek-v4-pro',
    'observedUsage:', '  enabled: true', '  apiKeyRef: env:OBSERVED', '',
  ].join('\n');
  writeFileSync(source, yaml);
  const result = spawnSync(process.execPath, [cli, '--dry-run', source], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Gemini.*plan.*Ultra.*Pro/);
  const preview = JSON.parse(result.stdout);
  assert.equal(preview.providers[0].driver, 'deepseek');
  assert.equal(preview.providers[1].driver, 'gemini');
  assert.ok(!Object.hasOwn(preview.providers[1], 'plan'));
  assert.deepEqual(readdirSync(dir), ['config.yml']);
  assert.equal(readFileSync(source, 'utf8'), yaml);

  const migration = migrateConfig(dir);
  assert.equal(migration.target, join(dir, 'config.json'));
  assert.equal(readFileSync(migration.backup, 'utf8'), yaml);
  assert.equal(existsSync(source), false);
  assert.deepEqual(JSON.parse(readFileSync(migration.target, 'utf8')), preview);
  assert.equal(loadConfig(dir).providers[0].driver, 'deepseek');
  assert.equal(loadConfig(dir).providers[0].type, 'openai');
});

test('JSON disk round-trip preserves disabled Claude and loads without credential or session paths', t => {
  const dir = tempDir(t);
  const target = join(dir, 'config.json');
  const original = JSON.stringify({ gateway, providers: [codex], claude: { enabled: false, models: ['m1', 'm2'] } });
  writeFileSync(target, original);
  const result = migrateConfig(target);
  assert.equal(result.target, target);
  assert.equal(readFileSync(result.backup, 'utf8'), original);
  const written = JSON.parse(readFileSync(target, 'utf8'));
  const entries = written.providers.filter(p => p.driver === 'claude');
  assert.deepEqual(entries, [{ id: 'claude', driver: 'claude', enabled: false, models: ['m1', 'm2'] }]);
  const cfg = loadConfig(dir);
  assert.deepEqual(cfg.allProviders.find(p => p.driver === 'claude')?.models, ['m1', 'm2']);
  assert.equal(cfg.allProviders.find(p => p.driver === 'claude')?.enabled, false);
  assert.equal(cfg.claude, null);
});

test('pre-write validation fails before creating any target or backup', t => {
  const dir = tempDir(t);
  const source = join(dir, 'legacy.json');
  const original = JSON.stringify({ gateway, providers: [codex], claude: { models: ['m1'] } });
  writeFileSync(source, original);
  for (const dryRun of [true, false]) {
    assert.throws(() => migrateConfig(source, { dryRun }), error => error instanceof ConfigError && /credentialFile/.test(error.message));
    assert.deepEqual(readdirSync(dir), ['legacy.json']);
    assert.equal(readFileSync(source, 'utf8'), original);
  }
});

test('ownerless settings are dropped with a notice, without creating phantom providers', () => {
  const activate = { model: 'm', codexModel: 'm', claudeModel: 'm', claudeCliTimeoutSec: 60,
    claudeTokenRefreshMarginSec: 0, geminiModel: 'm', geminiCliTimeoutSec: 60 };
  const { migrated, notices } = transformLegacyConfig({
    gateway, providers: [{ id: 'disabled', type: 'openai', enabled: false }], jobs: { activate },
    imageGeneration: { provider: 'missing', model: 'image' }, codexResetForecast: { enabled: false },
  });
  assert.deepEqual(migrated.providers, [{ id: 'disabled', driver: 'openai', enabled: false }]);
  assert.deepEqual(migrated.jobs.activate, {});
  assert.ok(!Object.hasOwn(migrated, 'imageGeneration'));
  assert.ok(!Object.hasOwn(migrated, 'codexResetForecast'));
  for (const key of [...Object.keys(activate).map(key => `jobs.activate.${key}`), 'imageGeneration', 'codexResetForecast']) {
    assert.ok(notices.some(notice => notice.includes(`Dropped ${key}:`)), key);
  }
});
