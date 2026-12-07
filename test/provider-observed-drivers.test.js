// provider-observed-drivers.test.js — MG91: unit + static isolation tests for
// the three observed capability drivers (codex/claude/gemini), each a thin
// manifest-aligned adapter over the shared local parsers in src/monitor/.
//
// The drivers are pure delegation modules: their correctness contract is
// (a) the exported metadata matches the manifest-aligned shapes, and
// (b) collect/validateBatch/quota hooks delegate to the local parsers with
// identical semantics. Delegation is verified against the parsers directly.
//
// Note: `loadObservedDriver` wiring lands with the parallel MG89 card; this
// file imports the driver modules directly.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as codex from '../src/providers/codex/observed.js';
import * as claude from '../src/providers/claude/observed.js';
import * as gemini from '../src/providers/gemini/observed.js';
import { collectCodex, validateCodexBatch } from '../src/monitor/codex-local.js';
import { collectClaude, validateClaudeBatch } from '../src/monitor/claude-local.js';
import {
  collectAntigravity,
  validateAntigravityBatch,
  validateAntigravityQuota,
  fetchAntigravityQuota,
  findAntigravityLogin,
} from '../src/monitor/antigravity-local.js';

const here = dirname(fileURLToPath(import.meta.url));
const NOW = 1_790_000_000_000;
const ts = new Date(NOW).toISOString();

const DRIVERS = [
  { name: 'codex', ns: codex, id: 'codex', clientId: 'codex-cli', path: 'codex-local', aliases: ['codex', 'codex-local'] },
  { name: 'claude', ns: claude, id: 'claude-code', clientId: 'claude-code', path: 'claude-code', aliases: ['claude', 'claude-code'] },
  { name: 'gemini', ns: gemini, id: 'antigravity', clientId: 'antigravity-cli', path: 'antigravity', aliases: ['gemini', 'antigravity'] },
];

const BASE_EXPORTS = ['id', 'clientId', 'path', 'providerScopeAliases', 'allowModel', 'defaultPaths', 'collect', 'validateBatch'];

/* ── export surface: named + default parity ── */

test('all three observed drivers export the full manifest-aligned surface', () => {
  for (const d of DRIVERS) {
    for (const key of BASE_EXPORTS) {
      assert.ok(d.ns[key] !== undefined, `${d.name}/observed.js must export ${key}`);
    }
    assert.equal(d.ns.id, d.id);
    assert.equal(d.ns.clientId, d.clientId);
    assert.equal(d.ns.path, d.path);
    assert.ok(Array.isArray(d.ns.providerScopeAliases));
    assert.deepEqual([...d.ns.providerScopeAliases], d.aliases);
    assert.ok(Object.isFrozen(d.ns.providerScopeAliases), `${d.name} providerScopeAliases must be frozen`);
    // default export is the same surface (functions by reference, metadata by value)
    assert.equal(d.ns.default.id, d.id);
    assert.equal(d.ns.default.clientId, d.clientId);
    assert.equal(d.ns.default.path, d.path);
    assert.deepEqual([...d.ns.default.providerScopeAliases], d.aliases);
    assert.equal(d.ns.default.allowModel, d.ns.allowModel);
    assert.equal(d.ns.default.defaultPaths, d.ns.defaultPaths);
    assert.equal(d.ns.default.collect, d.ns.collect);
    assert.equal(d.ns.default.validateBatch, d.ns.validateBatch);
  }
});

/* ── allowModel: exact parity with src/monitor/sources/* ── */

test('allowModel matches the existing source adapters', () => {
  // codex: allows anything (collectCodex already filters to official sessions)
  assert.equal(codex.allowModel('gpt-6'), true);
  assert.equal(codex.allowModel('claude-opus-4-6'), true);
  assert.equal(codex.allowModel('gemini-4-hydrogen'), true);
  assert.equal(codex.allowModel(undefined), true);
  // claude-code: only claude-* strings
  assert.equal(claude.allowModel('claude-opus-4-6'), true);
  assert.equal(claude.allowModel('claude-'), true);
  assert.equal(claude.allowModel('glm-4.7'), false);
  assert.equal(claude.allowModel('gemini-3-pro-preview'), false);
  assert.equal(claude.allowModel(undefined), false);
  assert.equal(claude.allowModel(123), false);
  assert.equal(claude.allowModel(null), false);
  // antigravity: only gemini-* strings
  assert.equal(gemini.allowModel('gemini-4-hydrogen'), true);
  assert.equal(gemini.allowModel('gemini-'), true);
  assert.equal(gemini.allowModel('claude-opus-4-6'), false);
  assert.equal(gemini.allowModel(undefined), false);
  assert.equal(gemini.allowModel(42), false);
  assert.equal(gemini.allowModel(null), false);
});

/* ── defaultPaths: exact POSIX and Win32 paths ── */

test('defaultPaths returns exact POSIX and Win32 paths for all 3 drivers', () => {
  const posixHome = '/home/u';
  const winHome = 'C:\\Users\\u';
  const cases = [
    {
      driver: codex,
      key: 'projectsDir',
      posix: '/home/u/.codex/sessions',
      win: 'C:\\Users\\u\\.codex\\sessions',
    },
    {
      driver: claude,
      key: 'projectsDir',
      posix: '/home/u/.claude/projects',
      win: 'C:\\Users\\u\\.claude\\projects',
    },
    {
      driver: gemini,
      key: 'conversationsDir',
      posix: '/home/u/.gemini/antigravity-cli/conversations',
      win: 'C:\\Users\\u\\.gemini\\antigravity-cli\\conversations',
    },
  ];
  for (const { driver, key, posix, win } of cases) {
    const mac = driver.defaultPaths({ platform: 'darwin', home: posixHome });
    assert.deepEqual(Object.keys(mac), [key]);
    assert.equal(mac[key], posix);
    const linuxPaths = driver.defaultPaths({ platform: 'linux', home: posixHome });
    assert.equal(linuxPaths[key], posix);
    const winPaths = driver.defaultPaths({ platform: 'win32', home: winHome });
    assert.deepEqual(Object.keys(winPaths), [key]);
    assert.equal(winPaths[key], win);
  }
});

/* ── validateBatch: accurate delegation for valid batches ── */

test('codex validateBatch delegates to validateCodexBatch and strips ok', () => {
  const body = {
    events: [
      {
        id: 'a'.repeat(64),
        client: 'cli',
        model: 'gpt-6',
        ts,
        usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 0 },
      },
      {
        id: 'b'.repeat(64),
        client: 'app',
        model: 'gpt-6-codex',
        ts,
        usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  };
  const rows = codex.validateBatch(body, { now: NOW, device: 'mac' });
  // exact parity with the sources/codex.js adapter (ok stripped from each row)
  const expected = validateCodexBatch(body, NOW, 'mac').map(({ ok, ...row }) => row);
  assert.deepEqual(rows, expected);
  for (const row of rows) assert.ok(!('ok' in row), 'codex rows must not carry ok');
  assert.equal(rows[0].eventId, 'a'.repeat(64));
  assert.equal(rows[0].client, 'codex-local-cli');
  assert.equal(rows[1].client, 'codex-local-app');
  assert.equal(rows[0].providerId, 'codex-local');
  assert.equal(rows[0].path, 'codex-local');
  assert.equal(rows[0].kind, 'observed');
  assert.equal(rows[0].device, 'mac');
  assert.equal(rows[0].reported, true);
  assert.deepEqual(rows[0].usage, { input: 100, output: 50, cacheRead: 20, cacheWrite: 0 });
  assert.equal(rows[1].device, 'mac');
  assert.deepEqual(codex.validateBatch({ events: [] }, { now: NOW, device: 'win-pc' }), []);
});

test('codex validateBatch rejects invalid batches (validation is delegated, not skipped)', () => {
  assert.throws(() => codex.validateBatch({ events: [{ id: 'x', client: 'cli', model: 'gpt-6', ts, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] }, { now: NOW, device: 'mac' }));
  assert.throws(() => codex.validateBatch({ events: [{ id: 'a'.repeat(64), client: 'other-client', model: 'gpt-6', ts, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] }, { now: NOW, device: 'mac' }));
  assert.throws(() => codex.validateBatch({ events: null }, { now: NOW, device: 'mac' }));
});

test('claude validateBatch delegates to validateClaudeBatch', () => {
  const body = {
    events: [
      { id: 'c'.repeat(64), model: 'claude-opus-4-6', ts, usage: { input: 10, output: 4, cacheRead: 6, cacheWrite: 0 } },
    ],
  };
  const rows = claude.validateBatch(body, { now: NOW, device: 'mac' });
  assert.deepEqual(rows, validateClaudeBatch(body, NOW, 'mac'));
  const [row] = rows;
  assert.equal(row.eventId, 'c'.repeat(64));
  assert.equal(row.model, 'claude-opus-4-6');
  assert.equal(row.upstreamModel, 'claude-opus-4-6');
  assert.equal(row.client, 'claude-sub-sync');
  assert.equal(row.providerId, 'claude');
  assert.equal(row.path, 'claude-code');
  assert.equal(row.kind, 'observed');
  assert.equal(row.device, 'mac');
  assert.equal(row.reported, true);
  assert.deepEqual(row.usage, { input: 10, output: 4, cacheRead: 6, cacheWrite: 0 });
  assert.ok(!('ok' in row), 'claude rows never carried ok');
  assert.deepEqual(claude.validateBatch({ events: [] }, { now: NOW, device: 'win-pc' }), []);
});

test('claude validateBatch rejects non-subscription models (validation is delegated)', () => {
  assert.throws(() => claude.validateBatch({ events: [{ id: 'c'.repeat(64), model: 'glm-4.7', ts, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] }, { now: NOW, device: 'mac' }));
  assert.throws(() => claude.validateBatch(null, { now: NOW, device: 'mac' }));
  assert.throws(() => claude.validateBatch({ events: [{ id: 'c'.repeat(64), model: 'claude-opus-4-6', ts, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] }, { now: NOW - 400000, device: 'mac' }));
});

test('gemini validateBatch delegates to validateAntigravityBatch', () => {
  const body = {
    events: [
      {
        id: 'b'.repeat(64),
        ts,
        model: 'gemini-4-hydrogen-tiered-high',
        upstreamModel: 'gemini-4-hydrogen-tiered-high',
        usage: { input: 10, output: 3, cacheRead: 2, cacheWrite: 0 },
      },
    ],
  };
  const rows = gemini.validateBatch(body, { now: NOW, device: 'mac' });
  assert.deepEqual(rows, validateAntigravityBatch(body, NOW, 'mac'));
  const [row] = rows;
  assert.equal(row.eventId, 'b'.repeat(64));
  assert.equal(row.model, 'gemini-4-hydrogen');
  assert.equal(row.upstreamModel, 'gemini-4-hydrogen-tiered-high');
  assert.equal(row.client, 'antigravity-cli');
  assert.equal(row.providerId, 'gemini');
  assert.equal(row.path, 'antigravity');
  assert.equal(row.kind, 'observed');
  assert.equal(row.device, 'mac');
  assert.equal(row.reported, true);
  assert.deepEqual(row.usage, { input: 10, output: 3, cacheRead: 2, cacheWrite: 0 });
  assert.ok(!('ok' in row), 'antigravity rows never carried ok');
  assert.deepEqual(gemini.validateBatch({ events: [] }, { now: NOW, device: 'win-pc' }), []);
});

test('gemini validateBatch rejects non-subscription models (validation is delegated)', () => {
  assert.throws(() => gemini.validateBatch({ events: [{ id: 'b'.repeat(64), model: 'claude-opus-4-6', ts, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] }, { now: NOW, device: 'mac' }));
});

/* ── collect: delegates to the shared local parsers ── */

test('collect delegates to the matching local parser (missing dir → empty events)', () => {
  const missing = join(here, 'mg-observed-missing-dir');
  // Each parser consumes a different path key; the drivers map paths.* onto it.
  const codexOut = codex.collect({ paths: { projectsDir: join(missing, 'sessions') }, state: {}, now: NOW });
  assert.deepEqual(codexOut.events, collectCodex({ sessionDir: join(missing, 'sessions'), state: {}, now: NOW }).events);
  const claudeOut = claude.collect({ paths: { projectsDir: join(missing, 'projects') }, state: {}, now: NOW });
  assert.deepEqual(claudeOut.events, collectClaude({ projectsDir: join(missing, 'projects'), state: {}, now: NOW }).events);
  const geminiOut = gemini.collect({ paths: { conversationsDir: join(missing, 'conversations') }, state: {}, now: NOW });
  assert.deepEqual(geminiOut.events, collectAntigravity({ conversationsDir: join(missing, 'conversations'), state: {}, now: NOW }).events);
  assert.deepEqual(geminiOut.events, []);
});

/* ── gemini quota hooks (display-only snapshot integration) ── */

test('gemini exports supportsQuotaPush and a frozen quotaHooks surface', () => {
  assert.equal(gemini.supportsQuotaPush, true);
  assert.equal(gemini.default.supportsQuotaPush, true);
  assert.equal(gemini.quotaHooks, gemini.default.quotaHooks);
  assert.ok(Object.isFrozen(gemini.quotaHooks));
  for (const key of ['wireProviderId', 'defaultBin', 'logDir', 'defaultKeychain', 'validateQuota', 'fetchQuota', 'findLogin']) {
    assert.ok(gemini.quotaHooks[key] !== undefined, `quotaHooks must expose ${key}`);
  }
  assert.equal(gemini.quotaHooks.wireProviderId, 'gemini');
  assert.deepEqual({ ...gemini.quotaHooks.defaultKeychain }, { service: 'gemini', account: 'antigravity' });
  assert.ok(Object.isFrozen(gemini.quotaHooks.defaultKeychain));
  assert.equal(typeof gemini.quotaHooks.validateQuota, 'function');
  assert.equal(typeof gemini.quotaHooks.fetchQuota, 'function');
  assert.equal(typeof gemini.quotaHooks.findLogin, 'function');
});

test('quotaHooks.defaultBin and logDir resolve exact POSIX and Win32 paths', () => {
  assert.equal(gemini.quotaHooks.defaultBin({ platform: 'darwin', home: '/home/u' }), '/home/u/.local/bin/agy');
  assert.equal(gemini.quotaHooks.defaultBin({ platform: 'linux', home: '/home/u' }), '/home/u/.local/bin/agy');
  assert.equal(gemini.quotaHooks.defaultBin({ platform: 'win32', home: 'C:\\Users\\u' }), 'C:\\Users\\u\\.local\\bin\\agy.exe');
  assert.equal(gemini.quotaHooks.logDir({ platform: 'darwin', home: '/home/u' }), '/home/u/.gemini/antigravity-cli/log');
  assert.equal(gemini.quotaHooks.logDir({ platform: 'win32', home: 'C:\\Users\\u' }), 'C:\\Users\\u\\.gemini\\antigravity-cli\\log');
});

const QUOTA_BODY = {
  fetchedAt: ts,
  quota: {
    fiveHour: { usedPercent: 40, resetsAt: new Date(NOW + 3600000).toISOString() },
    weekly: { usedPercent: 10, resetsAt: new Date(NOW + 86400000).toISOString() },
    groups: [{ name: 'Gemini', fiveHour: null, weekly: null }],
  },
};

test('quotaHooks.validateQuota delegates to validateAntigravityQuota', () => {
  assert.deepEqual(gemini.quotaHooks.validateQuota(QUOTA_BODY, NOW), validateAntigravityQuota(QUOTA_BODY, NOW));
  const out = gemini.quotaHooks.validateQuota(QUOTA_BODY, NOW);
  assert.equal(out.fiveHour.usedPercent, 40);
  assert.equal(out.fetchedAt, ts);
  // invalid snapshots are rejected by the delegated validator
  assert.throws(() => gemini.quotaHooks.validateQuota({ fetchedAt: ts, quota: {} }, NOW));
  assert.throws(() => gemini.quotaHooks.validateQuota({ fetchedAt: 'not-a-date', quota: { fiveHour: { usedPercent: 1, resetsAt: null } } }, NOW));
});

test('quotaHooks.fetchQuota delegates to fetchAntigravityQuota', async () => {
  const agyOut = {
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.75, reset_time: new Date(NOW + 3600000).toISOString() },
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5, reset_time: new Date(NOW + 86400000).toISOString() },
            ],
          },
        ],
      },
    },
  };
  const execFileFn = (bin, args, opts, cb) => {
    assert.equal(bin, 'agy');
    assert.ok(args.includes('/usage'));
    cb(null, JSON.stringify(agyOut));
  };
  const viaDriver = await gemini.quotaHooks.fetchQuota({ bin: 'agy', execFileFn, timeoutMs: 500 });
  const direct = await fetchAntigravityQuota({ bin: 'agy', execFileFn, timeoutMs: 500 });
  assert.deepEqual(viaDriver, direct);
  assert.equal(viaDriver.fiveHour.usedPercent, 25);
  assert.equal(viaDriver.weekly.usedPercent, 50);
  assert.deepEqual(viaDriver.fiveHour.resetsAt, new Date(NOW + 3600000).toISOString());
  // the Gemini group is the main window: hoisted to fiveHour/weekly, not repeated in groups
  assert.deepEqual(viaDriver.groups, []);
});

test('quotaHooks.findLogin delegates to findAntigravityLogin', () => {
  const logDir = join(here, 'mg-observed-missing-log');
  assert.equal(gemini.quotaHooks.findLogin(logDir, 0, NOW), null);
  assert.equal(gemini.quotaHooks.findLogin(logDir, 0, NOW, {}), findAntigravityLogin(logDir, 0, NOW, {}));
});

/* ── static isolation: zero gateway/ops/admin references ── */

/** Strip // and /* *\/ comments (import extraction must not be fooled by
 * commented-out imports). */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

/** All static (import/export-from) and dynamic import specifiers. */
function importSpecifiers(text) {
  const specs = [];
  for (const m of text.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) specs.push(m[1]);
  for (const m of text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(m[1]);
  for (const m of text.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) specs.push(m[1]);
  return [...new Set(specs)];
}

test('static isolation: observed drivers import zero gateway/ops/admin modules', () => {
  for (const name of ['codex', 'claude', 'gemini']) {
    const file = join(here, '..', 'src', 'providers', name, 'observed.js');
    const text = stripComments(readFileSync(file, 'utf8'));
    const specs = importSpecifiers(text);
    assert.ok(specs.length > 0, `${name}/observed.js must declare its imports`);
    for (const spec of specs) {
      const segments = spec.split('/');
      assert.ok(
        !segments.some((s) => ['gateway', 'ops', 'admin'].includes(s)),
        `${name}/observed.js must not import gateway/ops/admin: ${spec}`,
      );
      assert.ok(!/src\/(gateway|ops|admin)\//.test(spec), `${name}/observed.js forbidden layer path: ${spec}`);
      // hard isolation whitelist: Node built-ins + the sibling monitor local parser only
      assert.ok(
        spec === 'node:path' || /^(\.\.\/)+monitor\/[a-z0-9-]+-local\.js$/.test(spec),
        `${name}/observed.js imports outside the isolation whitelist: ${spec}`,
      );
    }
  }
});
