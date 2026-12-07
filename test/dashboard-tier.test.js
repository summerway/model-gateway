import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dashTier, resolveSubBuckets } from '../src/ops/dashboard-data.js';

test('dashTier: keeps usedPercent/resetsAt, null without a numeric usedPercent', () => {
  assert.deepEqual(dashTier({ usedPercent: 7, resetsAt: '2026-11-30T07:00:00Z', resetMs: 1 }), { usedPercent: 7, resetsAt: '2026-11-30T07:00:00Z' });
  assert.deepEqual(dashTier({ usedPercent: 0 }), { usedPercent: 0, resetsAt: null });
  assert.equal(dashTier(null), null);
  assert.equal(dashTier({ usedPercent: null }), null);
});

test('dashTier: passes windowSeconds through (codex Free primary window is 30 days)', () => {
  const t = dashTier({ usedPercent: 35, resetsAt: '2026-12-17T11:14:52.000Z', windowSeconds: 2592000, label: '30 天额度' });
  assert.deepEqual(t, { usedPercent: 35, resetsAt: '2026-12-17T11:14:52.000Z', windowSeconds: 2592000 });
  assert.equal('windowSeconds' in dashTier({ usedPercent: 1, windowSeconds: null }), false);
});

test('resolveSubBuckets: 优先 tiers.subBuckets（SubBucket 契约），窗口字段走 dashTier', () => {
  const src = readFileSync(new URL('../src/ops/dashboard-data.js', import.meta.url), 'utf8');
  assert.ok(src.includes('const SubBucket = {') === false, 'SubBucket 契约来自 providers/contract.js，不在 dashboard-data 重复定义');
  // subBuckets 直用（驱动已归一），桶内窗口过 dashTier（剔除 resetMs 等非口径字段）
  const direct = resolveSubBuckets({
    subBuckets: [{ id: 'claude-opus-4-5', label: 'Claude Opus 4.5', fiveHour: null, weekly: { usedPercent: 42, resetsAt: '2026-12-07T00:00:00Z', resetMs: 1 } }],
  });
  assert.deepEqual(direct, [{ id: 'claude-opus-4-5', label: 'Claude Opus 4.5', fiveHour: null, weekly: { usedPercent: 42, resetsAt: '2026-12-07T00:00:00Z' } }]);
  assert.deepEqual(resolveSubBuckets({}), []);
  assert.deepEqual(resolveSubBuckets(null), []);
});

test('resolveSubBuckets: 旧 claude weeklyModels / 旧 gemini groups 快照就地派生同构桶', () => {
  // claude 旧快照：weeklyModels（name 字段）→ 桶（仅周窗口）
  const legacyClaude = resolveSubBuckets({ weeklyModels: [
    { name: 'Claude Opus 4.5', usedPercent: 42, resetsAt: '2026-12-07T00:00:00Z' },
    { name: 'claude-haiku-4-5', usedPercent: 7 },
  ] });
  assert.deepEqual(legacyClaude, [
    { id: 'claude-opus-4-5', label: 'Claude Opus 4.5', fiveHour: null, weekly: { usedPercent: 42, resetsAt: '2026-12-07T00:00:00Z' } },
    { id: 'claude-haiku-4-5', label: 'claude-haiku-4-5', fiveHour: null, weekly: { usedPercent: 7, resetsAt: null } },
  ]);
  // gemini 旧快照：groups（name + 双窗口）→ 桶（5h+周）
  const legacyGemini = resolveSubBuckets({ groups: [{ name: 'Claude and GPT models', fiveHour: { usedPercent: 50, resetsAt: null }, weekly: { usedPercent: 0, resetsAt: null } }] });
  assert.deepEqual(legacyGemini, [{ id: 'claude-and-gpt-models', label: 'Claude and GPT models', fiveHour: { usedPercent: 50, resetsAt: null }, weekly: { usedPercent: 0, resetsAt: null } }]);
});

test('resolveSubBuckets: subBuckets 与旧字段并存时以 subBuckets 为准（不双计）', () => {
  const merged = resolveSubBuckets({
    subBuckets: [{ id: 'driver-bucket', label: '驱动归一', fiveHour: null, weekly: { usedPercent: 42 } }],
    groups: [{ name: '旧组', fiveHour: { usedPercent: 99 }, weekly: { usedPercent: 99 } }],
    weeklyModels: [{ name: '旧模型', usedPercent: 99 }],
  });
  assert.deepEqual(merged, [{ id: 'driver-bucket', label: '驱动归一', fiveHour: null, weekly: { usedPercent: 42, resetsAt: null } }]);
});
