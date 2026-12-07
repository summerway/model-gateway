import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defaultRegistry,
  driverNames,
  getManifest,
  hasDriver,
  listManifests,
  loadCapability,
  loadQuotaDriver,
  loadDiscoveryDriver,
  loadObservedDriver,
  loadTransportDriver,
  requireManifest,
  REQUIRED_CAPABILITY_SLOTS,
  validateManifest,
} from '../src/providers/index.js';

const DRIVERS = ['glm', 'deepseek', 'openai', 'codex', 'claude', 'dashscope', 'gemini'];

test('registers exactly the seven drivers in assembly order', () => {
  assert.deepEqual(driverNames(), DRIVERS);
  assert.equal(listManifests().length, 7);
  assert.deepEqual(listManifests().map((manifest) => manifest.driver), DRIVERS);
  assert.ok(Object.isFrozen(listManifests()));
  for (const driver of DRIVERS) {
    assert.equal(hasDriver(driver), true, `${driver} must be registered`);
    assert.equal(getManifest(driver)?.driver, driver);
    assert.equal(requireManifest(driver).driver, driver);
  }
  assert.equal(hasDriver('unknown'), false);
  assert.equal(getManifest('unknown'), null);
  assert.throws(() => requireManifest('unknown'), { name: 'TypeError', message: /Unknown.*unknown/ });
  assert.equal(defaultRegistry.driverNames(), driverNames());
});

test('every manifest passes validateManifest and declares all six capability slots explicitly', () => {
  for (const manifest of listManifests()) {
    assert.deepEqual(validateManifest(manifest), manifest);
    assert.ok(Object.isFrozen(manifest), `${manifest.driver} manifest must be frozen`);
    for (const slot of REQUIRED_CAPABILITY_SLOTS) {
      assert.ok(Object.hasOwn(manifest.capabilities, slot), `capabilities.${slot} must be declared on ${manifest.driver}`);
      assert.notEqual(manifest.capabilities[slot], undefined, `capabilities.${slot} must not be undefined on ${manifest.driver}`);
    }
  }
});

test("every manifest declares 'enabled' in configSchema.optional (config.js accepts providers[].enabled)", () => {
  for (const manifest of listManifests()) {
    assert.ok(
      manifest.configSchema.optional.includes('enabled'),
      `${manifest.driver} configSchema.optional must declare 'enabled'`,
    );
    // sanity: optional stays a duplicate-free string array after the addition
    const optional = manifest.configSchema.optional;
    assert.equal(new Set(optional).size, optional.length, `${manifest.driver} configSchema.optional must not contain duplicates`);
  }
});

const PLAN_CASES = {
  glm: [
    ['lite', 'Lite'], ['pro', 'Pro'], ['max', 'Max'],
    ['Coding Plan · Max', 'Max'], ['  Coding Plan · Lite  ', 'Lite'],
    ['Lite', 'Lite'], ['Max', 'Max'], ['Pro', 'Pro'],
    ['Coding Plan · ', null], ['Coding Plan ·', null], ['  Coding Plan ·  ', null],
  ],
  deepseek: [[' Prepaid ', 'Prepaid'], ['Prepaid', 'Prepaid']],
  openai: [[' pay-as-you-go ', 'pay-as-you-go'], ['BYOK', 'BYOK']],
  codex: [
    ['plus', 'Plus'], ['pro', 'Pro'], ['free', 'Free'], ['team', 'Team'],
    ['Plus', 'Plus'], ['Pro', 'Pro'], ['Free', 'Free'], ['Team', 'Team'],
  ],
  claude: [['pro', 'Pro'], ['max', 'Max'], ['Pro', 'Pro'], ['Max', 'Max']],
  dashscope: [[' 按量计费 ', '按量计费'], ['按量计费', '按量计费']],
  gemini: [
    ['Google AI Ultra', 'Ultra'], ['Google AI Pro', 'Pro'],
    ['  Google AI Ultra  ', 'Ultra'], ['google ai pro', 'Pro'],
    ['pro', 'Pro'], ['ultra', 'Ultra'], ['Ultra', 'Ultra'], ['Pro', 'Pro'],
    ['Google AI ', null], ['Google AI', null], ['google ai', null],
  ],
};

test('plan.normalize trims, strips vendor prefixes, and title-cases per driver', () => {
  for (const driver of DRIVERS) {
    const { normalize } = requireManifest(driver).plan;
    assert.equal(typeof normalize, 'function');
    for (const [raw, expected] of PLAN_CASES[driver]) {
      assert.equal(normalize(raw), expected, `${driver}.plan.normalize(${JSON.stringify(raw)})`);
    }
    for (const empty of [null, undefined, '', '   ']) {
      assert.equal(normalize(empty), null, `${driver}.plan.normalize(${JSON.stringify(empty)}) must resolve to null`);
    }
  }
});

const MODELS_DEV_PROVIDERS = {
  glm: ['zai', 'zhipuai'],
  deepseek: ['deepseek'],
  openai: ['openai'],
  codex: ['openai'],
  claude: ['anthropic'],
  dashscope: ['alibaba'],
  gemini: ['google'],
};

test('declares non-empty modelsDevProviders and a valid icon slug for every driver', () => {
  const slug = /^[a-z0-9][a-z0-9-]*$/;
  for (const manifest of listManifests()) {
    assert.ok(Array.isArray(manifest.modelsDevProviders) && manifest.modelsDevProviders.length > 0,
      `${manifest.driver} modelsDevProviders must be non-empty`);
    assert.deepEqual(manifest.modelsDevProviders, MODELS_DEV_PROVIDERS[manifest.driver]);
    assert.ok(slug.test(manifest.icon), `${manifest.driver} icon must be a lowercase slug`);
  }
  assert.deepEqual(requireManifest('glm').planModelsDevProviders, ['zai-coding-plan', 'zhipuai-coding-plan']);
});

test('disabled capability slots and none-quota drivers load lazily without any module import', async () => {
  assert.equal(await loadQuotaDriver('openai'), null);
  assert.equal(await loadCapability('openai', 'quota'), null);
  assert.equal(await loadCapability('claude', 'transport'), null);
  assert.equal(await loadTransportDriver('claude'), null);
  assert.equal(await loadCapability('deepseek', 'activation'), null);
  assert.equal(await loadCapability('gemini', 'discovery'), null);
  assert.equal(await loadDiscoveryDriver('gemini'), null);
  assert.equal(await loadObservedDriver('glm'), null);
});

const ROOT_FILES = ['contract.js', 'registry.js', 'index.js'];
const MANIFEST_FILES = DRIVERS.map((driver) => `${driver}/manifest.js`);
const PROVIDERS_ROOT = fileURLToPath(new URL('../src/providers/', import.meta.url));

// Strip // and /* */ comments while preserving string literals, so a comment
// cannot mask a real import ("/* x */ import './quota.js'") and an import
// specifier containing "//" cannot corrupt the scan. Line structure is kept.
function stripComments(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') { out += source[i] + (source[i + 1] ?? ''); i += 2; continue; }
        out += source[i];
        i += 1;
        if (source[i - 1] === quote) break;
      }
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue; // the newline itself is emitted on the next iteration
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

// Matches static import / re-export statements only: `import ... from 'x'`,
// bare `import 'x'`, and `export ... from 'x'`. Dynamic `import(`...`)` uses
// backticks or mid-expression positions, so it never matches here.
function staticImportSpecs(source) {
  const pattern = /(?:^|[\n;])[ \t]*(?:import\b[^;'"]*?\bfrom\s*|import\s*|export\b[^;'"]*?\bfrom\s*)['"]([^'"]+)['"]/g;
  return [...source.matchAll(pattern)].map((match) => match[1]);
}

// Resolve a relative specifier against the owning file's directory → path
// relative to the providers root (forward slashes; `../..` escapes it).
// Bare / absolute specifiers resolve to null (no filesystem meaning here).
function specRelPath(file, spec) {
  if (!spec.startsWith('.')) return null;
  return path.relative(PROVIDERS_ROOT, path.resolve(PROVIDERS_ROOT, path.dirname(file), spec)).replaceAll('\\', '/');
}

// Driver capability implementation modules: root and manifest files may never
// statically reference any of them — they stay behind the registry's lazy
// dynamic loaders (see PLAN §2.4).
const DRIVER_MODULE_FILES = ['quota.js', 'activation.js', 'transport.js', 'discovery.js', 'observed.js'];
const DRIVER_MODULE_PATTERN = new RegExp(`(^|/)(${DRIVER_MODULE_FILES.map((name) => name.replace('.', '\\.')).join('|')})$`);

function assertNoLayerOrQuotaReference(file, spec) {
  for (const layer of ['gateway', 'ops', 'monitor', 'admin']) {
    assert.ok(!spec.includes(`../${layer}/`), `${file} must not statically import from the ${layer} layer: ${spec}`);
  }
  for (const moduleFile of DRIVER_MODULE_FILES) {
    assert.ok(!spec.includes(moduleFile), `${file} must not statically reference a ${moduleFile} driver module: ${spec}`);
  }
  const rel = specRelPath(file, spec);
  for (const layer of ['gateway', 'ops', 'monitor', 'admin']) {
    assert.ok(rel !== `../${layer}` && !(rel && rel.startsWith(`../${layer}/`)),
      `${file} must not statically import from the ${layer} layer (resolved): ${spec}`);
  }
  assert.ok(!rel || !DRIVER_MODULE_PATTERN.test(rel),
    `${file} must not statically reference a driver capability module (resolved): ${spec}`);
}

// Root files (contract/registry/index) may reach into driver directories only
// via the literal `./<driver>/manifest.js` form — the resolved-path rule also
// catches escapes like `../providers/glm/manifest.js` that re-enter a driver
// directory without matching the literal pattern.
function assertRootFileDriverImports(file, spec) {
  if (/^\.\/[a-z0-9-]+\//.test(spec)) {
    const allowed = file === 'index.js'
      && /^\.\/[a-z0-9-]+\/manifest\.js$/.test(spec)
      && DRIVERS.includes(spec.slice(2, spec.indexOf('/', 2)));
    assert.ok(allowed, `${file} may import driver directories only as ./<driver>/manifest.js: ${spec}`);
  }
  const rel = specRelPath(file, spec);
  if (rel && !rel.startsWith('..') && DRIVERS.includes(rel.split('/')[0])) {
    const driver = rel.split('/')[0];
    assert.ok(file === 'index.js' && spec === `./${driver}/manifest.js`,
      `${file} may import driver directories only as ./<driver>/manifest.js (resolved): ${spec}`);
  }
}

// Manifest files may not statically import from any sibling driver directory,
// whether spelled literally (`../glm/...`) or via a resolved path that lands
// inside another driver's directory.
function assertManifestSiblingImports(file, spec) {
  assert.ok(!/^\.\.\/[a-z0-9-]+\//.test(spec), `${file} must not statically import from sibling driver directories: ${spec}`);
  const rel = specRelPath(file, spec);
  const ownDriver = file.split('/')[0];
  const targetDriver = rel && !rel.startsWith('..') ? rel.split('/')[0] : null;
  assert.ok(!targetDriver || !DRIVERS.includes(targetDriver) || targetDriver === ownDriver,
    `${file} must not statically import from sibling driver directories (resolved): ${spec}`);
}

test('provider sources have zero static imports across layers, into quota modules, or between drivers', () => {
  for (const file of [...ROOT_FILES, ...MANIFEST_FILES]) {
    const source = readFileSync(new URL(`../src/providers/${file}`, import.meta.url), 'utf8');
    // Comments are stripped first: an inline `/* x */ import './quota.js'`
    // must not slip past the scanner.
    const specs = staticImportSpecs(stripComments(source));

    for (const spec of specs) {
      assertNoLayerOrQuotaReference(file, spec);
      if (ROOT_FILES.includes(file)) assertRootFileDriverImports(file, spec);
      else assertManifestSiblingImports(file, spec);
    }
  }
});

test('isolation scanner negative tests: comment-masked driver module imports and ../providers escapes are caught', () => {
  // A comment in front of a real import used to hide it from the regex; the
  // scanner must still extract (and reject) the specifier.
  const masked = `import { ok } from './contract.js';\n/* x */ import './quota.js';\nexport { y } from './gemini/quota.js';\n`
    + "/* x */ import './transport.js';\nimport './activation.js';\nexport * from './discovery.js';\nimport './observed.js';\n";
  const specs = staticImportSpecs(stripComments(masked));
  assert.deepEqual(specs, [
    './contract.js', './quota.js', './gemini/quota.js',
    './transport.js', './activation.js', './discovery.js', './observed.js',
  ]);
  assert.throws(() => assertNoLayerOrQuotaReference('glm/manifest.js', specs[1]), /quota\.js driver module/);
  assert.throws(() => assertNoLayerOrQuotaReference('index.js', specs[2]), /quota\.js driver module/);
  for (const [file, spec] of [['glm/manifest.js', specs[3]], ['index.js', specs[4]], ['codex/manifest.js', specs[5]], ['gemini/manifest.js', specs[6]]]) {
    assert.throws(() => assertNoLayerOrQuotaReference(file, spec), /driver module/);
  }

  // An import escaping the providers root and re-entering a driver directory
  // (`../providers/glm/manifest.js`) must be rejected for root files even
  // though it does not match the literal `./<driver>/` pattern.
  const escape = '../providers/glm/manifest.js';
  assert.equal(specRelPath('index.js', escape), 'glm/manifest.js');
  assert.throws(() => assertRootFileDriverImports('index.js', escape), /only as \.\/<driver>\/manifest\.js/);
  assert.doesNotThrow(() => assertRootFileDriverImports('index.js', './glm/manifest.js'));

  // Cross-layer escapes spelled with inner `..` segments must resolve and be rejected.
  assert.throws(() => assertNoLayerOrQuotaReference('glm/manifest.js', '../../monitor/store.js'), /monitor layer/);
  assert.throws(() => assertManifestSiblingImports('glm/manifest.js', '../codex/manifest.js'), /sibling driver/);
});

test('index.js statically imports only registry.js, contract.js, and the seven driver manifests', () => {
  const source = readFileSync(new URL('../src/providers/index.js', import.meta.url), 'utf8');
  const specs = staticImportSpecs(stripComments(source));
  const expected = ['./contract.js', './registry.js', ...DRIVERS.map((driver) => `./${driver}/manifest.js`)];
  assert.deepEqual(specs.toSorted(), expected.toSorted());
  assert.deepEqual(
    specs.filter((spec) => /^\.\/[a-z0-9-]+\/manifest\.js$/.test(spec)),
    DRIVERS.map((driver) => `./${driver}/manifest.js`),
  );
});
