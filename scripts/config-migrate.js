#!/usr/bin/env node
import { constants, copyFileSync, existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConfigError, findConfigFile, validateConfig } from '../src/config.js';
import { atomic } from '../src/config-file.js';
import { parseYaml } from '../src/yaml.js';

const mapping = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const activationKeys = {
  model: ['glm', 'model'],
  codexModel: ['codex', 'model'],
  claudeModel: ['claude', 'model'],
  claudeCliTimeoutSec: ['claude', 'cliTimeoutSec'],
  claudeTokenRefreshMarginSec: ['claude', 'tokenRefreshMarginSec'],
  geminiModel: ['gemini', 'model'],
  geminiCliTimeoutSec: ['gemini', 'cliTimeoutSec'],
};

function requireMapping(value, path) {
  if (!mapping(value)) throw new ConfigError(`${path}: must be a mapping`);
  return value;
}

export function transformLegacyConfig(raw) {
  const migrated = structuredClone(requireMapping(raw, 'config'));
  const notices = [];
  const providers = migrated.providers ??= [];
  if (!Array.isArray(providers)) throw new ConfigError('providers: must be a list');
  for (const [index, entry] of providers.entries()) {
    const provider = requireMapping(entry, `providers[${index}]`);
    if (!Object.hasOwn(provider, 'type')) continue;
    const driver = provider.type === 'openai' && typeof provider.baseUrl === 'string' && /api\.deepseek\.com/i.test(provider.baseUrl)
      ? 'deepseek' : provider.type;
    if (Object.hasOwn(provider, 'driver') && provider.driver !== driver) {
      throw new ConfigError(`providers[${index}]: conflicting type and driver`);
    }
    provider.driver = driver;
    delete provider.type;
  }

  if (migrated.claude != null) {
    const claude = requireMapping(migrated.claude, 'claude');
    providers.push({ ...claude, id: 'claude', driver: 'claude' });
  }
  delete migrated.claude;

  if (migrated.embeddings != null) {
    const { type, defaultDimensions, balanceAccessKeyIdRef, balanceAccessKeySecretRef, ...fields } =
      requireMapping(migrated.embeddings, 'embeddings');
    if (type !== 'dashscope') throw new ConfigError('embeddings.type: only dashscope is supported');
    const quota = {};
    if (balanceAccessKeyIdRef != null) quota.balanceAccessKeyIdRef = balanceAccessKeyIdRef;
    if (balanceAccessKeySecretRef != null) quota.balanceAccessKeySecretRef = balanceAccessKeySecretRef;
    providers.push({
      ...fields, id: 'dashscope', driver: 'dashscope',
      endpoints: { embeddings: defaultDimensions === undefined ? {} : { defaultDimensions } },
      ...(Object.keys(quota).length ? { quota } : {}),
    });
  }
  delete migrated.embeddings;

  const codex = providers.filter(provider => provider.driver === 'codex');
  const ownerless = (key, driver) => notices.push(`Dropped ${key}: no matching ${driver} provider.`);
  const fold = (owner, group, key, value) => {
    const block = owner[group] === undefined ? (owner[group] = {}) : requireMapping(owner[group], `${owner.id}.${group}`);
    if (Object.hasOwn(block, key)) throw new ConfigError(`${owner.id}.${group}.${key}: already configured`);
    block[key] = value;
  };
  if (migrated.imageGeneration != null) {
    const { provider, ...images } = requireMapping(migrated.imageGeneration, 'imageGeneration');
    const owner = codex.find(entry => entry.id === provider);
    if (owner) fold(owner, 'endpoints', 'images', images);
    else ownerless('imageGeneration', 'codex');
  }
  delete migrated.imageGeneration;
  if (migrated.codexResetForecast != null) {
    const forecast = requireMapping(migrated.codexResetForecast, 'codexResetForecast');
    const owner = codex.find(entry => entry.enabled !== false) ?? codex[0];
    if (owner) fold(owner, 'addons', 'resetForecast', forecast);
    else ownerless('codexResetForecast', 'codex');
  }
  delete migrated.codexResetForecast;

  if ((migrated.observedUsage ?? migrated.codexUsage)?.enabled === true && !providers.some(provider => provider.driver === 'gemini')) {
    providers.push({ id: 'gemini', driver: 'gemini', displayName: 'Gemini' });
    notices.push('Set the Gemini provider plan to your subscription tier (e.g. Ultra or Pro).');
  }
  const activate = migrated.jobs?.activate;
  for (const [key, [driver, field]] of Object.entries(activationKeys)) {
    if (!Object.hasOwn(activate ?? {}, key)) continue;
    const owners = providers.filter(provider => provider.driver === driver);
    if (!owners.length) ownerless(`jobs.activate.${key}`, driver);
    else if (activate[key] != null && !(field === 'model' && activate[key] === '')) {
      for (const provider of owners) {
        const block = provider.activation === undefined ? (provider.activation = {}) : requireMapping(provider.activation, `${provider.id}.activation`);
        if (!Object.hasOwn(block, field)) block[field] = activate[key];
      }
    }
    delete activate[key];
  }
  return { migrated, notices };
}

export function migrateConfig(pathOrDir = process.env.MODEL_GATEWAY_CONFIG_DIR ?? 'config', { dryRun = false } = {}) {
  const path = resolve(pathOrDir);
  const source = statSync(path).isDirectory() ? findConfigFile(path) : path;
  const ext = extname(source);
  if (!['.yaml', '.yml', '.json'].includes(ext)) throw new ConfigError('Expected .yaml, .yml, or .json config');
  const target = join(dirname(source), 'config.json');
  const backup = `${source}.bak`;
  const text = readFileSync(source, 'utf8');
  const { migrated, notices } = transformLegacyConfig(ext === '.json' ? JSON.parse(text) : parseYaml(text));
  validateConfig(structuredClone(migrated), { source });
  if (ext !== '.json') notices.push('YAML 注释不会保留');
  const result = { source, target, backup, migrated, notices };
  if (dryRun) return result;
  if (source !== target && existsSync(target)) throw new Error('config.json already exists; refusing to overwrite');
  if (existsSync(backup)) throw new Error(`${backup} already exists; refusing to overwrite`);
  copyFileSync(source, backup, constants.COPYFILE_EXCL);
  let written = false;
  try {
    atomic(target, JSON.stringify(migrated, null, 2) + '\n');
    written = true;
    if (source !== target) unlinkSync(source);
  } catch (error) {
    if (written && source !== target) unlinkSync(target);
    unlinkSync(backup);
    throw error;
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const dryRun = args.includes('--dry-run');
    const positional = args.filter(arg => arg !== '--dry-run');
    if (positional.length > 1 || positional[0]?.startsWith('-')) throw new Error('Usage: npm run config:migrate -- [path-or-dir] [--dry-run]');
    const { source, target, backup, migrated, notices } = migrateConfig(positional[0], { dryRun });
    for (const notice of notices) console.error(notice);
    console.log(dryRun ? JSON.stringify(migrated, null, 2) : `Migrated ${source} → ${target}; backup: ${backup}`);
  }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
