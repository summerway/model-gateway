// Antigravity CLI 本地用量解析：protobuf wire blob 字段号、游标推进、模型归一与批次校验。
// 会话库用 node:sqlite 现建（表结构与 1.1.x 对齐：gen_metadata / steps），protobuf blob 按字段号手拼。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { collectAntigravity, parseAntigravityGen, normalizeAntigravityModel, validateAntigravityBatch, parseAntigravityUsage, validateAntigravityQuota } from '../src/monitor/antigravity-local.js';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

/* ── protobuf wire format 拼装 ── */
const varint = (n) => { let v = BigInt(n); const out = []; for (;;) { let b = Number(v & 0x7fn); v >>= 7n; if (v) { b |= 0x80; out.push(b); } else { out.push(b); return Uint8Array.from(out); } } };
const field = (no, wt) => varint((BigInt(no) << 3n) | BigInt(wt));
const lenDelim = (no, payload) => Buffer.concat([field(no, 2), varint(payload.length), payload]);
const vint = (no, n) => Buffer.concat([field(no, 0), varint(n)]);
const protoTs = (ms) => Buffer.concat([vint(1, Math.floor(ms / 1000)), vint(2, (ms % 1000) * 1e6)]);

/** 生成一行的 gen_metadata.data blob；ts 为 null 表示 1.1.x 哨兵对象（无逐条时间）。 */
function genBlob({ model = 'gemini-4-hydrogen-tiered-high', input = 100, outText = 20, thinking = 5, cacheRead = 30, responseId = 'resp-1', ts = null, rid11 = true }) {
  const usage = Buffer.concat([
    vint(2, input), vint(5, cacheRead), vint(9, outText), vint(10, thinking),
    lenDelim(rid11 ? 11 : 7, Buffer.from(responseId)),
  ]);
  const chat = Buffer.concat([
    lenDelim(4, usage), lenDelim(19, Buffer.from(model)),
    lenDelim(9, ts === null ? lenDelim(4, Buffer.from('sentinel')) : protoTs(ts.getTime())),
  ]);
  return lenDelim(1, chat);
}

/** 省略 #19 模型字段的生成行（续写行）。 */
function genBlobNoModel({ responseId, input = 7, ts }) {
  const usage = Buffer.concat([vint(2, input), vint(5, 0), vint(9, 2), vint(10, 1), lenDelim(11, Buffer.from(responseId))]);
  return lenDelim(1, Buffer.concat([lenDelim(4, usage), lenDelim(9, protoTs(ts.getTime()))]));
}

/** steps.metadata blob：#35 responseId + #1 步骤时间。 */
const stepBlob = (responseId, ms) => Buffer.concat([lenDelim(1, protoTs(ms)), lenDelim(35, Buffer.from(responseId))]);

function makeDb(path, { gen = [], steps = [] } = {}) {
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER)');
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB)');
  const ins = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');
  for (const [i, blob] of gen.entries()) ins.run(i, blob, blob.length);
  const insStep = db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)');
  for (const [i, blob] of steps.entries()) insStep.run(i, blob);
  db.close();
}

const now = Date.now();
const day = (n) => now - n * 86400000;

/* ── parseAntigravityGen ── */
test('parseAntigravityGen 解析 usage/responseId/模型，thinking 并入输出', () => {
  const gen = parseAntigravityGen(genBlob({ input: 11, cacheRead: 4, outText: 6, thinking: 3, responseId: 'rid-x', ts: new Date(day(0)) }));
  assert.deepEqual(gen.usage, { input: 11, output: 9, cacheRead: 4, cacheWrite: 0 });
  assert.equal(gen.responseId, 'rid-x');
  assert.equal(gen.model, 'gemini-4-hydrogen-tiered-high');
  assert.equal(gen.ts, new Date(day(0)).toISOString());
  // 哨兵时间对象 → ts 为 null，由 steps 回填
  assert.equal(parseAntigravityGen(genBlob({ responseId: 'rid-y' })).ts, null);
  // responseId #7 兜底（旧字段号，同值）
  assert.equal(parseAntigravityGen(genBlob({ responseId: 'rid-7', rid11: false })).responseId, 'rid-7');
  assert.equal(parseAntigravityGen(new Uint8Array(0)), null);
  assert.equal(parseAntigravityGen(lenDelim(1, Buffer.alloc(0))), null); // chat 无 usage → null
});

/* ── normalizeAntigravityModel ── */
test('normalizeAntigravityModel 剥离服务档后缀', () => {
  assert.equal(normalizeAntigravityModel('gemini-4-hydrogen-tiered-high'), 'gemini-4-hydrogen');
  assert.equal(normalizeAntigravityModel('gemini-4-argon-trial'), 'gemini-4-argon');
  assert.equal(normalizeAntigravityModel('gemini-4-hydrogen'), 'gemini-4-hydrogen');
  assert.equal(normalizeAntigravityModel(''), null);
  assert.equal(normalizeAntigravityModel(null), null);
  assert.equal(normalizeAntigravityModel(123), null);
});

/* ── collectAntigravity ── */
test('collectAntigravity 从 steps 回填时间、归一模型并推进游标', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mg-antigravity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  makeDb(join(dir, 'a.db'), {
    gen: [genBlob({ responseId: 'r1', ts: new Date(day(0)) }), genBlob({ responseId: 'r2' })], // r2 无行内时间
    steps: [stepBlob('r2', day(0))], // r2 由 steps 回填
  });
  const first = collectAntigravity({ conversationsDir: dir, now, state: {} });
  assert.equal(first.events.length, 2);
  assert.deepEqual(first.events.map((e) => [e.model, e.upstreamModel, e.usage.input, e.usage.output, e.ts]), [
    ['gemini-4-hydrogen', 'gemini-4-hydrogen-tiered-high', 100, 25, new Date(day(0)).toISOString()],
    ['gemini-4-hydrogen', 'gemini-4-hydrogen-tiered-high', 100, 25, new Date(day(0)).toISOString()],
  ]);
  assert.notEqual(first.events[0].id, first.events[1].id); // responseId 参与 eventId 哈希
  assert.equal(first.events[0].id.length, 64);
  // 二次采集：游标已推进，无新事件；无 steps 回填的新行也无时间 → 剔除
  const second = collectAntigravity({ conversationsDir: dir, now, state: first.state });
  assert.equal(second.events.length, 0);
  const db = new DatabaseSync(join(dir, 'a.db'));
  db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(2, genBlob({ responseId: 'r3' }), 10);
  db.close();
  const third = collectAntigravity({ conversationsDir: dir, now, state: first.state });
  assert.deepEqual(third.events, []);
});

test('collectAntigravity 跳过非订阅模型，续写行沿用上一行模型', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mg-antigravity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  makeDb(join(dir, 'a.db'), {
    gen: [
      genBlob({ model: 'gpt-4o', responseId: 'x1', ts: new Date(day(0)) }), // 非订阅模型 → 剔除
      genBlob({ model: 'gemini-4-argon', responseId: 'x2', ts: new Date(day(0)) }),
      genBlobNoModel({ responseId: 'x4', ts: new Date(day(0)) }), // 省略 #19 → 沿用 lastModel
    ],
  });
  const out = collectAntigravity({ conversationsDir: dir, now, state: {} });
  assert.deepEqual(out.events.map((e) => [e.model, e.usage.input]), [
    ['gemini-4-argon', 100],
    ['gemini-4-argon', 7], // 无模型行继承 gemini-4-argon
  ]);
  // 上一行是网关模型时，续写行继承同样会被剔除（不产生伪 gemini 记录）
  makeDb(join(dir, 'g.db'), {
    gen: [
      genBlob({ model: 'glm-5.3', responseId: 'y1', ts: new Date(day(0)) }),
      genBlobNoModel({ responseId: 'y2', ts: new Date(day(0)) }), // 继承 glm-5.3 → 剔除
    ],
  });
  const again = collectAntigravity({ conversationsDir: dir, now, state: {} });
  assert.deepEqual(again.events.map((e) => [e.model, e.usage.input]), [
    ['gemini-4-argon', 100],
    ['gemini-4-argon', 7],
  ]); // g.db 两行均未混入
});

test('collectAntigravity 跳过超期与未来时间、按 mtime 过滤旧文件、identity 变化重读', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mg-antigravity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  makeDb(join(dir, 'old.db'), { gen: [genBlob({ responseId: 'o1', ts: new Date(day(0)) })] });
  utimesSync(join(dir, 'old.db'), new Date(day(100)), new Date(day(100))); // 文件早于保留期 → 不读
  makeDb(join(dir, 'b.db'), {
    gen: [
      genBlob({ responseId: 'b1', ts: new Date(day(91)) }), // 事件早于保留期 → 剔除
      genBlob({ responseId: 'b2', ts: new Date(day(0)) }),
      genBlob({ responseId: 'b3', ts: new Date(now + 3600000) }), // 未来时间 → 剔除
    ],
  });
  const out = collectAntigravity({ conversationsDir: dir, now, state: {} });
  assert.equal(out.events.length, 1);
  assert.equal(out.state.files[join(dir, 'old.db')], undefined);
  // identity 失配（文件被替换）→ 从头重读
  const state = structuredClone(out.state);
  state.files[join(dir, 'b.db')].identity = '999:999';
  const reread = collectAntigravity({ conversationsDir: dir, now, state });
  assert.equal(reread.events.length, 1); // 只有 b2 可采（b1 超期、b3 未来）
});

test('collectAntigravity 目录不存在与 limit 截断', (t) => {
  const empty = collectAntigravity({ conversationsDir: join(tmpdir(), 'mg-antigravity-missing-xyz'), state: {} });
  assert.deepEqual(empty.events, []);
  const dir = mkdtempSync(join(tmpdir(), 'mg-antigravity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  makeDb(join(dir, 'c.db'), { gen: [0, 1, 2].map((i) => genBlob({ responseId: `c${i}`, ts: new Date(day(0)) })) });
  const out = collectAntigravity({ conversationsDir: dir, now, state: {}, limit: 2 });
  assert.equal(out.events.length, 2);
  const rest = collectAntigravity({ conversationsDir: dir, now, state: out.state });
  assert.equal(rest.events.length, 1);
});

/* ── validateAntigravityBatch ── */
const ts = new Date(now).toISOString();
const ev = (over = {}) => ({ id: 'b'.repeat(64), ts, model: 'gemini-4-hydrogen', usage: { input: 10, output: 3, cacheRead: 2, cacheWrite: 0 }, ...over });

test('validateAntigravityBatch 产出 observed 记录：模型归一、原始 id 存 upstreamModel', () => {
  const [row] = validateAntigravityBatch({ events: [ev({ model: 'gemini-4-hydrogen-tiered-high', upstreamModel: 'gemini-4-hydrogen-tiered-high' })] }, now, 'mac');
  assert.equal(row.model, 'gemini-4-hydrogen');
  assert.equal(row.upstreamModel, 'gemini-4-hydrogen-tiered-high');
  assert.equal(row.eventId, 'b'.repeat(64));
  assert.equal(row.client, 'antigravity-cli');
  assert.equal(row.providerId, 'gemini');
  assert.equal(row.path, 'antigravity');
  assert.equal(row.kind, 'observed');
  assert.equal(row.device, 'mac');
  assert.equal(row.reported, true);
  assert.deepEqual(row.usage, { input: 10, output: 3, cacheRead: 2, cacheWrite: 0 });
  // 未提供 upstreamModel 时补归一后的模型
  const [bare] = validateAntigravityBatch({ events: [ev()] }, now, 'win-pc');
  assert.equal(bare.upstreamModel, 'gemini-4-hydrogen');
  assert.equal(bare.device, 'win-pc');
  assert.deepEqual(validateAntigravityBatch({ events: [] }, now, 'mac'), []);
});

test('validateAntigravityBatch 拒绝非订阅模型、残缺与超量批次', () => {
  const invalid = [
    () => validateAntigravityBatch({}),
    () => validateAntigravityBatch({ events: new Array(501).fill(ev()) }),
    () => validateAntigravityBatch({ events: [ev({ model: 'gpt-4o' })] }, now),
    () => validateAntigravityBatch({ events: [ev({ model: 'not-gemini' })] }, now),
    () => validateAntigravityBatch({ events: [ev({ id: 'zz' })] }, now),
    () => validateAntigravityBatch({ events: [ev({ ts: 'not-a-date' })] }, now),
    () => validateAntigravityBatch({ events: [ev({ ts: new Date(now + 600000).toISOString() })] }, now),
    () => validateAntigravityBatch({ events: [ev({ usage: { input: 1 } })] }, now),
    () => validateAntigravityBatch({ events: [ev({ usage: { input: -1, output: 1, cacheRead: 0, cacheWrite: 0 } })] }, now),
    () => validateAntigravityBatch({ events: [ev({ upstreamModel: 'gemini-$bad' })] }, now),
  ];
  for (const fn of invalid) assert.throws(fn, /events|无效/);
});

/* ── 额度快照订阅档位透传（MG71 / P1.1）── */
const USAGE_FIXTURE = JSON.parse(readFileSync(join(fixtures, 'antigravity-usage.json'), 'utf8'));
const USAGE_ULTRA_FIXTURE = JSON.parse(readFileSync(join(fixtures, 'antigravity-usage-ultra.json'), 'utf8'));
const QUOTA_NOW = Date.parse('2026-11-26T06:00:00Z');

test('parseAntigravityUsage：真实 fixture 无 plan 字段 → 返回对象不含 level（输出不变）', () => {
  const q = parseAntigravityUsage(USAGE_FIXTURE);
  assert.ok(q);
  assert.equal('level' in q, false);
  assert.deepEqual(Object.keys(q).sort(), ['fiveHour', 'groups', 'weekly']);
});

test('parseAntigravityUsage：动态 Ultra 输出（command.data.plan）→ level 透传', () => {
  const q = parseAntigravityUsage(USAGE_ULTRA_FIXTURE);
  assert.equal(q.level, 'Google AI Ultra');
  // 除新增 level 外与真实 fixture 同源（超 fixture 仅多 plan 字段）
  const real = parseAntigravityUsage(USAGE_FIXTURE);
  assert.deepEqual(q.fiveHour, real.fiveHour);
  assert.deepEqual(q.weekly, real.weekly);
  assert.deepEqual(q.groups, real.groups);
});

test('parseAntigravityUsage：tier/level 别名与容错（超长/空串省略，非字符串忽略）', () => {
  const tierAlias = structuredClone(USAGE_FIXTURE);
  tierAlias.command.data.tier = 'Google AI Pro';
  assert.equal(parseAntigravityUsage(tierAlias).level, 'Google AI Pro');
  const levelAlias = structuredClone(USAGE_FIXTURE);
  levelAlias.command.data.level = 'Ultra';
  assert.equal(parseAntigravityUsage(levelAlias).level, 'Ultra');
  const tooLong = structuredClone(USAGE_FIXTURE);
  tooLong.command.data.plan = 'x'.repeat(65);
  assert.equal('level' in parseAntigravityUsage(tooLong), false, '>64 字符省略');
  const empty = structuredClone(USAGE_FIXTURE);
  empty.command.data.plan = '';
  assert.equal('level' in parseAntigravityUsage(empty), false, '空串省略');
  const nonString = structuredClone(USAGE_FIXTURE);
  nonString.command.data.plan = 42;
  assert.equal('level' in parseAntigravityUsage(nonString), false, '非字符串忽略');
});

test('parseAntigravityUsage：纯空白 plan 不破坏摄取、也不遮蔽合法 tier/level（validLevel 透传）', () => {
  // plan 为纯空白（旧实现会原样透传 → 接收端整体拒收）：现在直接跳过，快照照常产出
  const ws = structuredClone(USAGE_FIXTURE);
  ws.command.data.plan = '   ';
  const wsq = parseAntigravityUsage(ws);
  assert.ok(wsq, '纯空白 plan 不再破坏摄取');
  assert.equal('level' in wsq, false);
  assert.deepEqual(Object.keys(wsq).sort(), ['fiveHour', 'groups', 'weekly']);
  // 纯空白 plan 不遮蔽后面的合法 tier：按 plan → tier → level 顺序取首个合法值
  const shadow = structuredClone(USAGE_FIXTURE);
  shadow.command.data.plan = ' \t ';
  shadow.command.data.tier = 'Google AI Pro';
  assert.equal(parseAntigravityUsage(shadow).level, 'Google AI Pro');
  // plan 非法（含控制字符）+ tier 也非法 + level 合法 → 取 level
  const cascade = structuredClone(USAGE_FIXTURE);
  cascade.command.data.plan = 'bad\nplan';
  cascade.command.data.tier = 'x'.repeat(65);
  cascade.command.data.level = 'Ultra';
  assert.equal(parseAntigravityUsage(cascade).level, 'Ultra');
  // 三个候选全部非法 → 省略 level，摄取不受影响
  const none = structuredClone(USAGE_FIXTURE);
  none.command.data.plan = '   ';
  none.command.data.tier = 7;
  none.command.data.level = null;
  const noneQ = parseAntigravityUsage(none);
  assert.equal('level' in noneQ, false);
  assert.ok(noneQ.weekly && noneQ.fiveHour, '其余字段照常产出');
  // 合法但带首尾空白的 plan → 原样透传（trim 由接收端负责）
  const padded = structuredClone(USAGE_FIXTURE);
  padded.command.data.plan = '  Ultra  ';
  assert.equal(parseAntigravityUsage(padded).level, '  Ultra  ');
});

test('validateAntigravityQuota：合法 level 接收并透传；缺失时输出不含 level', () => {
  const quota = parseAntigravityUsage(USAGE_ULTRA_FIXTURE);
  const ok = validateAntigravityQuota({ quota, fetchedAt: '2026-11-26T06:00:00Z' }, QUOTA_NOW);
  assert.equal(ok.level, 'Google AI Ultra');
  assert.ok(ok.weekly && ok.fiveHour, '其余字段照常透传');
  const bare = validateAntigravityQuota({ quota: parseAntigravityUsage(USAGE_FIXTURE), fetchedAt: '2026-11-26T06:00:00Z' }, QUOTA_NOW);
  assert.equal('level' in bare, false);
  // 去空格后非空即可
  const padded = validateAntigravityQuota({ quota: { ...quota, level: '  Google AI Ultra  ' }, fetchedAt: '2026-11-26T06:00:00Z' }, QUOTA_NOW);
  assert.equal(padded.level, 'Google AI Ultra');
});

test('validateAntigravityQuota：非法 level（类型/空/超长/控制字符/纯空格）整体拒收', () => {
  const quota = parseAntigravityUsage(USAGE_FIXTURE);
  const cases = [
    42,
    '',
    '   ',
    'x'.repeat(65),
    'Google AI Ultra\n',
    'Google\x00AI',
  ];
  for (const level of cases) {
    assert.throws(
      () => validateAntigravityQuota({ quota: { ...quota, level }, fetchedAt: '2026-11-26T06:00:00Z' }, QUOTA_NOW),
      { message: '无效额度快照' },
      `level=${JSON.stringify(level)} 必须拒收`,
    );
  }
  // null 显式出现也算「提供了非法值」→ 拒收（缺省须整体省略字段）
  assert.throws(() => validateAntigravityQuota({ quota: { ...quota, level: null }, fetchedAt: '2026-11-26T06:00:00Z' }, QUOTA_NOW), /无效额度快照/);
});
