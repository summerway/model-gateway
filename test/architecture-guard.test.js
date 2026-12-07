// architecture-guard.test.js — Phase 1 静态反回归护栏（MG73），Phase 3 收口加固（MG95）。
//
// Phase 1 已把 provider 分支收拢进 src/providers 驱动清单：这份守卫扫描清理过的文件，
// 钉住「不得重新出现厂商名分支」的口径，防止后续改动悄悄回退到 if (p.type === 'glm') 形态。
// Phase 3 后 PHASE_2_3_ALLOWLIST 归零、扫描范围扩到 src/collect，并补上 monitor 层
// 隔离与驱动分发反回归断言。全部断言实跑，零 skip。

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(root, rel), 'utf8');

// ── Phase 1 已清理文件：逐条钉死不允许出现的残留 ──

test('server.js: no hardcoded monitor provider synthesis or Google AI badge', () => {
  const src = read('src/server.js');
  assert.ok(!src.includes("'Google AI Pro'"), 'server.js must not hardcode the Google AI Pro badge');
  assert.ok(!src.includes('claudeMonitorProvider'), 'server.js must not synthesize claudeMonitorProvider');
  assert.ok(!src.includes('geminiMonitorProvider'), 'server.js must not synthesize geminiMonitorProvider');
});

test('quota-probe.js: dispatches through provider drivers only', () => {
  const src = read('src/ops/jobs/quota-probe.js');
  assert.ok(!src.includes('isDeepseekProvider'), 'quota-probe.js must not use isDeepseekProvider');
  for (const op of ['===', '!==']) {
    for (const m of src.matchAll(new RegExp(String.raw`\b(?:p|provider|st)\??\.type\s*${op}\s*['"][^'"]+['"]`, 'g'))) {
      assert.fail(`quota-probe.js must not branch on p.type (found: ${m[0]})`);
    }
  }
  for (const legacy of ['glm-quota.js', 'deepseek-quota.js', 'codex-quota.js', 'claude-quota.js', 'aliyun-bss.js']) {
    assert.ok(!src.includes(legacy), `quota-probe.js must not import ${legacy} directly`);
  }
});

test('dashboard-data.js: provider cards are driver-manifest driven', () => {
  const src = read('src/ops/dashboard-data.js');
  for (const op of ['===', '!==']) {
    for (const m of src.matchAll(new RegExp(String.raw`\b(?:p|provider)\??\.type\s*${op}\s*['"][^'"]+['"]`, 'g'))) {
      assert.fail(`dashboard-data.js must not branch on p.type (found: ${m[0]})`);
    }
  }
  assert.ok(!src.includes("['glm',"), 'dashboard-data.js must not hardcode vendor arrays');
  assert.ok(!src.includes("'Google AI'"), 'dashboard-data.js must not strip vendor prefixes by string literal');
  // 正则式前缀剥离（/Google\s+AI/i 这类）也不得回流：厂商前缀归一只属于驱动 manifest
  assert.ok(!VENDOR_PREFIX_STRIP.test(src), 'dashboard-data.js must not strip vendor prefixes via regex patterns (e.g. /Google\\s+AI/i)');
  for (const m of src.matchAll(/\[\s*(?:'glm'|"glm")\s*,/g)) {
    assert.fail(`dashboard-data.js must not contain hardcoded vendor arrays (found: ${m[0]})`);
  }
});

test('vendor prefix regex scanner: catches /Google\\s+AI/i style patterns, ignores clean sources', () => {
  // 负例自检：manifest 式前缀剥离子正则必须被扫出
  const offender = "const value = String(raw).replace(/^Google\\s+AI\\s*/i, '').trim();";
  assert.ok(VENDOR_PREFIX_STRIP.test(offender), 'scanner must catch /Google\\s+AI/i style prefix stripping');
  const offender2 = "const v = raw.replace(/^Coding\\s+Plan\\s+·\\s*/, '');";
  assert.ok(VENDOR_PREFIX_STRIP.test(offender2), 'scanner must catch /Coding\\s+Plan\\s+·/ style prefix stripping');
  // 干净源（驱动归一透传 / 常规字符串）不误报
  assert.equal(VENDOR_PREFIX_STRIP.test('const plan = manifest.plan.normalize(raw.level);'), false);
  assert.equal(VENDOR_PREFIX_STRIP.test("label = 'Google AI Ultra';"), false, 'plain string literals are not regex stripping');
});

test('src/monitor/**: stays inside the monitor layer (monitor ⊥ ops/gateway)', () => {
  // monitor 是只读观测层：目录下任何文件（含 sources/ 子目录）都不得静态或动态
  // import ../ops/ 或 ../gateway/ —— observed-quota.js / pricing.js / store.js /
  // internal-routes.js / sources/* 一视同仁。静态 import 与动态 import() 的模块
  // 说明符都是字符串字面量，故按字符串命中扫描；'../../ops/…' 这类更深路径也
  // 包含 '../ops/' 子串，一并扫出。
  const offenders = [];
  for (const file of listFiles(join(root, 'src/monitor'))) {
    const rel = relative(root, file).replaceAll('\\', '/');
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/['"][^'"]*\.\.\/(?:ops|gateway)\/[^'"]*['"]/g)) {
      offenders.push(`${rel}: ${m[0]}`);
    }
  }
  assert.deepEqual(offenders, [], `src/monitor must not import from ../ops/ or ../gateway/ (found:\n${offenders.join('\n')})`);
});

// ── Phase 2/3 清理收口（MG95）：允许名单归零 ──

// Phase 3 已把全部厂商分支收进 src/providers 驱动清单：遗留名单必须保持为空。
// 新的厂商差异只能落在 src/providers/<driver>/ 的 manifest / capability 模块里。
const PHASE_2_3_ALLOWLIST = [];

test('PHASE_2_3_ALLOWLIST: zero entries (Phase 3 closeout)', () => {
  assert.deepEqual(PHASE_2_3_ALLOWLIST, [], 'no allowlisted legacy vendor-branch files may remain');
  for (const rel of PHASE_2_3_ALLOWLIST) {
    assert.ok(existsSync(join(root, rel)), `allowlisted file ${rel} must exist — remove it once cleaned`);
  }
});

const GUARD_DIRS = ['src/ops', 'src/gateway', 'src/monitor', 'src/dashboard', 'src/collect'];

// 全部 7 个驱动名（含 deepseek/openai）：`.type === 'glm'` / `.type !== "codex"`
// （任意接收者名）。比较运算符与字符串字面量之间用 \s*（含换行）匹配 ——
// 分行写比较（`.type ===\n  'deepseek'`）不能绕过扫描。
const VENDOR_DRIVERS = ['glm', 'deepseek', 'openai', 'codex', 'claude', 'dashscope', 'gemini'];
const VENDOR_BRANCH = new RegExp(String.raw`\.type\s*(?:===|!==)\s*['"](?:${VENDOR_DRIVERS.join('|')})['"]`, 'g');

// 厂商前缀的正则式剥离（`/Google\s+AI/i`、`/Coding\s+Plan\s+·/` 这类）属于驱动
// manifest.plan.normalize，不得回流聚合层。
const VENDOR_PREFIX_STRIP = /\b(?:Google|Coding|BigModel|zhipuai|Anthropic|智谱)\s*\\[sSwWdD+*]/;

/** 厂商分支扫描器：返回源码里全部命中（全文件扫描，跨行有效）。 */
function vendorBranchOffenders(src) {
  return [...src.matchAll(VENDOR_BRANCH)].map((m) => m[0]);
}

/** 命中位置所在的源码行（多行命中时报起始行，便于定位）。 */
function lineAt(src, index) {
  const start = src.lastIndexOf('\n', index) + 1;
  const nl = src.indexOf('\n', index);
  return src.slice(start, nl === -1 ? undefined : nl).trim() || src.slice(index, index + 40);
}

function listFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else if (/\.(js|html)$/.test(entry)) out.push(full);
  }
  return out;
}

test('no unlisted file in ops/gateway/monitor/dashboard/collect introduces vendor p.type branches', () => {
  const offenders = [];
  for (const dir of GUARD_DIRS) {
    for (const file of listFiles(join(root, dir))) {
      // 相对路径统一用 path.relative + 正斜杠（平台分隔符无关）
      const rel = relative(root, file).replaceAll('\\', '/');
      if (PHASE_2_3_ALLOWLIST.includes(rel)) continue; // 已排期 Phase 2/3 清理
      const src = readFileSync(file, 'utf8');
      for (const match of vendorBranchOffenders(src)) {
        offenders.push(`${rel}: ${lineAt(src, src.indexOf(match)) || match}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `new vendor p.type branches must go through src/providers driver metadata (or PHASE_2_3_ALLOWLIST if scheduled):\n${offenders.join('\n')}`);
});

test('vendor branch scanner: all 7 drivers, multi-line comparisons, and no false positives', () => {
  // 负例扫描器自检：任一驱动名（含旧扫描器漏掉的 deepseek/openai）命中一次
  for (const driver of VENDOR_DRIVERS) {
    assert.equal(vendorBranchOffenders(`provider.type === '${driver}';`).length, 1, driver);
    assert.equal(vendorBranchOffenders(`if (st.type !== "${driver}") continue;`).length, 1, driver);
  }
  // 换行分隔的比较运算符与字符串字面量也必须命中（旧扫描器按行切分时会漏掉）
  assert.equal(vendorBranchOffenders('const x = p.type ===\n  \'deepseek\';').length, 1);
  assert.equal(vendorBranchOffenders('if (provider.type !==\n\t"openai") return;').length, 1);
  // 非厂商字符串 / 相近但不同的属性名不误报
  assert.deepEqual(vendorBranchOffenders("p.type === 'custom';"), []);
  assert.deepEqual(vendorBranchOffenders('p.typeName === "glm";'), []);
  assert.deepEqual(vendorBranchOffenders("p.type === 'glm-provider';"), []);
});

// ── Phase 2（MG78 驱动化收尾，MG80 钉住）：激活链路只走 provider 驱动清单 / 通用
// :providerId 端点 —— 厂商专用方法、硬编码 activator 路径与前端厂商名单不得回流 ──

test('window-activator.js: dispatches through activation drivers only', () => {
  const src = read('src/ops/jobs/window-activator.js');
  // MG78 已把 WindowActivator 收拢到通用 claim/report：厂商专用方法名不得复活
  for (const legacy of ['claimClaudeActivation', 'reportClaudeResult', 'claimGeminiActivation', 'reportGeminiResult', '#activateViaGlm', '#activateViaCodex']) {
    assert.ok(!src.includes(legacy), `window-activator.js must not reintroduce vendor-specific activation (${legacy})`);
  }
  // 厂商 type 分支零容忍（扫描器与全局口径一致，任意接收者名）
  assert.deepEqual(vendorBranchOffenders(src), [], 'window-activator.js must dispatch through activation drivers, not provider.type branches');
  // 分发必须经过驱动懒加载与 manifest（Phase 2 契约：能力声明在 src/providers）
  assert.ok(src.includes('loadActivationDriver'), 'window-activator.js must load activation drivers via loadActivationDriver');
  assert.ok(src.includes('getManifest'), 'window-activator.js must consult provider manifests via getManifest');
});

test('auth.js: dynamic activator claimAuth via provider manifest', () => {
  const src = read('src/auth.js');
  // 委托执行器的授权路径必须从 manifest.capabilities.activation.claimAuth 动态取得，
  // 不得硬编码厂商 activator 端点
  assert.ok(!src.includes('/internal/activator/gemini/'), 'auth.js must not hardcode the gemini activator path');
  assert.ok(!src.includes('/internal/activator/claude/'), 'auth.js must not hardcode the claude activator path');
  assert.ok(src.includes('getManifest'), 'auth.js must resolve activator authorization via getManifest');
});

test('ops/internal-routes.js: generic :providerId activator routes', () => {
  const src = read('src/ops/internal-routes.js');
  // 通用 :providerId claim/result 端点：厂商字面量路由与厂商专用调用不得回流
  assert.ok(!src.includes('/internal/activator/claude/'), 'ops/internal-routes.js must not hardcode the claude activator route');
  assert.ok(!src.includes('/internal/activator/gemini/'), 'ops/internal-routes.js must not hardcode the gemini activator route');
  assert.ok(!src.includes('claimGemini'), 'ops/internal-routes.js must not call vendor-specific claimGemini');
  assert.ok(!src.includes('reportGemini'), 'ops/internal-routes.js must not call vendor-specific reportGemini');
});

test('console.html: markersHtml does not hardcode vendor list', () => {
  // ⚡ 门控只看 activation.active：前端厂商名单（['glm', 'claude', 'codex', 'gemini']）
  // 不得回流，新驱动接入不需要改前端
  assert.ok(!read('src/dashboard/console.html').includes("['glm', 'claude', 'codex', 'gemini']"), 'console.html markersHtml must gate on activation.active, not a hardcoded vendor list');
});

// ── Phase 3（MG95 收口）：驱动分发反回归 ──
// 核心链路必须经 src/providers/index.js 的 manifest / 懒加载驱动分发，
// 厂商 .type 分支与 legacy 探测入口零容忍。

test('deepseek-quota.js: no legacy isDeepseekProvider entry point', () => {
  const src = read('src/ops/deepseek-quota.js');
  assert.ok(!src.includes('isDeepseekProvider'), 'deepseek-quota.js must not export or define isDeepseekProvider');
});

test('gateway core dispatches through provider manifests and transport drivers', () => {
  // router.js / registry.js 按 manifest.capabilities.transport 分发并懒加载 transport.js；
  // chain.js 经 manifest.capabilities.quota 判断链路降级；三者都不得再按厂商 type 分支。
  for (const rel of ['src/gateway/chain.js', 'src/gateway/providers/registry.js', 'src/gateway/router.js']) {
    const src = read(rel);
    assert.ok(src.includes('getManifest'), `${rel} must consult provider manifests via getManifest`);
    assert.deepEqual(vendorBranchOffenders(src), [], `${rel} must carry zero vendor .type branches`);
  }
  for (const rel of ['src/gateway/providers/registry.js', 'src/gateway/router.js']) {
    assert.ok(read(rel).includes('loadTransportDriver'), `${rel} must dispatch transport via loadTransportDriver`);
  }
});

test('model-guard.js dispatches through discovery drivers', () => {
  const src = read('src/ops/jobs/model-guard.js');
  assert.ok(src.includes('loadDiscoveryDriver'), 'model-guard.js must load discovery drivers via loadDiscoveryDriver');
  assert.ok(src.includes('getManifest'), 'model-guard.js must consult provider manifests via getManifest');
  assert.deepEqual(vendorBranchOffenders(src), [], 'model-guard.js must carry zero vendor .type branches');
});

test('collect/index.js sources antigravity quota push via monitor sources registry', () => {
  const src = read('src/collect/index.js');
  // 额度推送接线由驱动 observed.js 声明、经 quotaPushSources 汇出；
  // collect 不得再直接 import ../monitor/antigravity-local.js 的厂商函数。
  assert.ok(src.includes('quotaPushSources'), 'collect/index.js must source quota push hooks via quotaPushSources');
  assert.ok(!src.includes('fetchAntigravityQuota'), 'collect/index.js must not import fetchAntigravityQuota directly');
  assert.ok(!src.includes('findAntigravityLogin'), 'collect/index.js must not import findAntigravityLogin directly');
  assert.ok(!src.includes('../monitor/antigravity-local.js'), 'collect/index.js must not import ../monitor/antigravity-local.js directly');
});

test('test/*.test.js: every HTTP-listening test guards server.close() via after() or finally', () => {
  const offenders = [];
  for (const file of listFiles(join(root, 'test'))) {
    const rel = relative(root, file).replaceAll('\\', '/');
    if (rel === 'test/architecture-guard.test.js') continue;
    const src = readFileSync(file, 'utf8');
    if (!src.includes('.listen(')) continue;
    const hasGuard = /\b(?:t\.)?after\s*\(|\bfinally\b/.test(src);
    if (!hasGuard) offenders.push(rel);
  }
  assert.deepEqual(
    offenders,
    [],
    `test files calling .listen() must guard server.close() with t.after()/after() or try...finally so failed assertions cannot leak listening sockets and hang node --test:\n${offenders.join('\n')}`,
  );
});
