// antigravity-local.js — Antigravity CLI（Gemini Code Assist 订阅）本地会话用量解析。
//
// 数据面：~/.gemini/antigravity-cli/conversations/<convoId>.db（SQLite，每会话一库）。
//   gen_metadata(idx, data, size)：每次模型生成一行，data 为 protobuf wire blob ——
//     #1 chatMetadata { #4 usage{ #2 新增输入, #5 cacheRead, #9 输出文本, #10 thinking,
//                        #11 responseId }, #19 model, #9 时间对象（旧版含 #4 Timestamp，
//                        1.1.x 为哨兵对象、无逐条时间）}
//   steps(idx, ..., metadata)：步骤元数据，#35 = 对应生成的 responseId、#1 = 步骤 Timestamp ——
//     1.1.x 生成行的时间来源（本机 184/184 行可回填，且无未来时间戳）。
// 字段号来自 protobuf wire format 逆向（两个独立实现互证），属内部格式、CLI 升级可能变动：
//   解析按字段号容错读取，任何不认识的形状只跳过该行，不中断采集。
// 用量口径：input = #2（新增非缓存输入；#1 是每会话固定 ~1.5k 的系统提示计数，不计）、
//   cacheRead = #5、output = #9 + #10（thinking 并入输出）；无 cacheWrite 字段，记 0。
// 模型 id 剥离服务档后缀归一到 models.dev 计价 id（gemini-4-hydrogen-tiered-high →
//   gemini-4-hydrogen、gemini-4-argon-trial → gemini-4-argon），原始 id 存 upstreamModel。
// 只产出官方订阅模型（gemini-*）；与 Claude/Codex 采集器同构：只读计数与归因，不读正文。

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const ANTIGRAVITY_CLI_CLIENT = 'antigravity-cli';
const RETENTION_MS = 90 * 86400000; // 与 UsageLog 明细保留期一致
const safe = (v) => Number.isSafeInteger(v) && v >= 0;
const decode = (b) => new TextDecoder().decode(b);
const printable = (s) => (typeof s === 'string' && /^[\x21-\x7e]{1,200}$/.test(s) ? s : null);

/** protobuf wire format 极简读取：[(fieldNo, value)]，varint → BigInt，长度分隔 → Uint8Array。
 *  非法长度/越界抛错（调用方按行捕获、跳过）。 */
function wireFields(b) {
  const out = [];
  let i = 0;
  const readVarint = () => {
    let shift = 0n, val = 0n;
    for (;;) {
      if (i >= b.length) throw new Error('truncated varint');
      const x = b[i]; i++;
      val |= BigInt(x & 0x7f) << shift;
      if (!(x & 0x80)) return val;
      shift += 7n;
      if (shift > 63n) throw new Error('varint too long');
    }
  };
  while (i < b.length) {
    const tag = readVarint();
    const fieldNo = Number(tag >> 3n), wt = Number(tag & 7n);
    if (fieldNo === 0) throw new Error('field 0');
    if (wt === 0) out.push([fieldNo, readVarint()]);
    else if (wt === 2) {
      const n = Number(readVarint());
      if (n > b.length - i) throw new Error('truncated bytes');
      out.push([fieldNo, b.subarray(i, i + n)]);
      i += n;
    } else if (wt === 5) { out.push([fieldNo, b.subarray(i, i + 4)]); i += 4; }
    else if (wt === 1) { out.push([fieldNo, b.subarray(i, i + 8)]); i += 8; }
    else throw new Error(`wire type ${wt}`);
  }
  return out;
}

/** protobuf Timestamp {1: seconds, 2: nanos} → ISO 字符串；缺失/越界返回 null。 */
function protoTimestamp(b) {
  let sec = null, nanos = 0;
  for (const [fn, v] of wireFields(b)) {
    if (typeof v !== 'bigint') continue;
    if (fn === 1) sec = Number(v);
    else if (fn === 2) nanos = Number(v);
  }
  if (sec === null || !Number.isSafeInteger(sec) || sec < 0 || sec > 4e10) return null;
  return new Date(sec * 1000 + Math.floor(nanos / 1e6)).toISOString();
}

/** steps.metadata → responseId(#35) → Timestamp(#1)；同一 responseId 取首次出现。 */
function stepTimes(db) {
  const map = new Map();
  for (const { metadata } of db.prepare('SELECT metadata FROM steps').all()) {
    if (!(metadata instanceof Uint8Array) || !metadata.length) continue;
    let rid = null, ts = null;
    try {
      for (const [fn, v] of wireFields(metadata)) {
        if (typeof v === 'bigint') continue;
        if (fn === 35 && rid === null) rid = printable(decode(v));
        else if (fn === 1 && ts === null) ts = protoTimestamp(v);
      }
    } catch { continue; }
    if (rid && ts && !map.has(rid)) map.set(rid, ts);
  }
  return map;
}

const TIER_SUFFIX = /-(?:tiered-(?:high|medium|low|base)|trial)$/;

/** Antigravity 内部模型 id → models.dev 计价 id：剥离服务档后缀（tiered-high/medium/low/base、trial）。 */
export function normalizeAntigravityModel(model) {
  return typeof model === 'string' && model ? model.replace(TIER_SUFFIX, '') : null;
}

/**
 * gen_metadata.data（protobuf blob）→ { responseId, model, ts, usage }；残缺/不认识的行返回 null。
 * ts 来自旧版生成行内的 Timestamp；1.1.x 及以后为 null，由调用方用 steps 表回填。
 */
export function parseAntigravityGen(data) {
  if (!(data instanceof Uint8Array) || !data.length) return null;
  let chat = null;
  for (const [fn, v] of wireFields(data)) if (fn === 1 && typeof v !== 'bigint') chat = v;
  if (!chat) return null;
  let model = null, usageBlob = null, timeBlob = null;
  for (const [fn, v] of wireFields(chat)) {
    if (typeof v === 'bigint') continue;
    if (fn === 19) model = printable(decode(v));
    else if (fn === 4) usageBlob = v;
    else if (fn === 9) timeBlob = v;
  }
  if (!usageBlob) return null;
  let input = 0, cacheRead = 0, outText = 0, thinking = 0, rid11 = null, rid7 = null;
  for (const [fn, v] of wireFields(usageBlob)) {
    if (typeof v !== 'bigint') {
      if (fn === 11) rid11 ??= printable(decode(v));
      else if (fn === 7) rid7 ??= printable(decode(v));
      continue;
    }
    const n = Number(v);
    if (!safe(n)) return null;
    if (fn === 2) input = n;
    else if (fn === 5) cacheRead = n;
    else if (fn === 9) outText = n;
    else if (fn === 10) thinking = n;
  }
  const usage = { input, output: outText + thinking, cacheRead, cacheWrite: 0 };
  if (!Object.values(usage).every(safe)) return null;
  let ts = null;
  if (timeBlob) { try { ts = protoTimestamp(timeBlob); } catch { ts = null; } }
  return { responseId: rid11 ?? rid7 ?? null, model, ts, usage };
}

/**
 * Mac 采集：读取每个会话库 idx 游标之后的 gen_metadata 行，产出至多 limit 条事件。
 * state = { files: { [path]: { idx, identity } } }；返回 { events, state }，游标只在接收确认后保存。
 * 时间取值顺序：生成行内 Timestamp（旧版）→ steps 表按 responseId 回填 → 无时间证据跳过该行。
 */
export function collectAntigravity({ conversationsDir, state = {}, now = Date.now(), limit = 500 }) {
  const next = structuredClone(state); next.files ??= {};
  const events = [];
  const cutoff = now - RETENTION_MS;
  let files = [];
  try {
    files = readdirSync(conversationsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.db'))
      .map((e) => join(conversationsDir, e.name))
      .filter((file) => statSync(file).mtimeMs >= cutoff)
      .sort();
  } catch { /* 目录不存在（未安装 Antigravity CLI）→ 空采集 */ }
  for (const file of files) {
    if (events.length >= limit) break;
    const stat = statSync(file);
    const identity = `${stat.dev}:${stat.ino}`;
    let cursor = next.files[file];
    if (!cursor || (cursor.identity && cursor.identity !== identity)) cursor = next.files[file] = { idx: -1 };
    cursor.identity = identity;
    if (stat.size === 0) continue; // 建库未写入
    let db;
    try { db = new DatabaseSync(file, { readOnly: true }); } catch { continue; } // WAL 独占/损坏 → 下轮再试
    try {
      const rows = db.prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx').all(cursor.idx);
      if (!rows.length) continue;
      const stepMap = stepTimes(db);
      let lastModel = null; // 个别续写行省略 #19 → 沿用同会话上一行的模型
      for (const { idx, data } of rows) {
        if (events.length >= limit) break;
        cursor.idx = idx;
        let gen = null;
        try { gen = parseAntigravityGen(data); } catch { continue; }
        if (!gen) continue;
        if (gen.model) lastModel = gen.model;
        const model = normalizeAntigravityModel(gen.model ?? lastModel);
        if (!model || !model.startsWith('gemini-')) continue; // 经网关/非订阅模型不重复计数
        const ts = gen.ts ?? (gen.responseId ? stepMap.get(gen.responseId) : null);
        if (!ts || Date.parse(ts) < cutoff || Date.parse(ts) > now + 300000) continue;
        events.push({
          id: createHash('sha256').update(`antigravity:${gen.responseId ?? `${file}:${idx}`}`).digest('hex'),
          ts, model,
          ...(gen.model && gen.model !== model ? { upstreamModel: gen.model } : {}),
          usage: gen.usage,
        });
      }
    } finally { db.close(); }
  }
  const alive = new Set(files);
  for (const file of Object.keys(next.files)) if (!alive.has(file)) delete next.files[file];
  return { events, state: next };
}

/** 接收端校验：Mac 推送的 Antigravity 批次 → UsageLog observed 记录（原始模型 id 存 upstreamModel）。 */
export function validateAntigravityBatch(body, now = Date.now(), device = 'mac') {
  if (!Array.isArray(body?.events) || body.events.length > 500) throw new Error('events 必须为最多 500 条的数组');
  return body.events.map((e) => {
    const model = normalizeAntigravityModel(e?.model);
    if (!e || typeof e.id !== 'string' || !/^[a-f0-9]{64}$/.test(e.id)
      || !model || !/^gemini-[a-zA-Z0-9._-]{1,100}$/.test(model)
      || (e.upstreamModel !== undefined && (typeof e.upstreamModel !== 'string' || !/^gemini-[a-zA-Z0-9._-]{1,100}$/.test(e.upstreamModel)))
      || typeof e.ts !== 'string' || !Number.isFinite(Date.parse(e.ts)) || Date.parse(e.ts) > now + 300000
      || !['input', 'output', 'cacheRead', 'cacheWrite'].every((k) => safe(e.usage?.[k]))) throw new Error('无效用量记录');
    return {
      eventId: e.id, ts: new Date(e.ts).toISOString(), model, upstreamModel: e.upstreamModel ?? model,
      client: ANTIGRAVITY_CLI_CLIENT, providerId: 'gemini', path: 'antigravity', kind: 'observed', device,
      usage: Object.fromEntries(['input', 'output', 'cacheRead', 'cacheWrite'].map((k) => [k, e.usage[k]])), reported: true,
    };
  });
}

// ── 订阅额度快照（官方 CLI `agy -p /usage --output-format json`）──────────────────
// 形态（2026-11 实测 agy 1.1.x）：command.data.groups[] = { name, description, buckets[] }，
//   bucket = { id, name, window: '5h'|'weekly', remaining_fraction: 0..1, reset_time: ISO }；
//   同组模型共享 5h 与周两个窗口，额度按 token 成本折算消耗（只能展示百分比，不能与 token 换算）。
//   reset_time 为 1970 纪元 = 窗口尚未开始计时（该组未用过）→ resetsAt null。
// 只走官方 CLI：不读 OAuth token、不碰本地 language server CSRF；0 token、不建会话。
// 解析容错：只认 window ∈ {5h, weekly} 且 remaining_fraction 为 [0,1] 数值的桶，其余跳过。

const QUOTA_WINDOWS = { '5h': 'fiveHour', weekly: 'weekly' };
const QUOTA_GROUP_MAX = 8;
const groupName = (s) => (typeof s === 'string' ? s.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 60) : '');

/** 单个桶 → { usedPercent, resetsAt, disabled? }；形状不认识返回 null。
 * 周额度用尽时官方 CLI 把 5h 桶标 "disabled": true（remaining_fraction 可能仍是旧值，也可能缺失）——
 * 此时照常出 tier 并带 disabled: true（fraction 缺失/非法 → usedPercent null），由看板显示「不适用」；
 * 非 disabled 桶不新增 disabled 字段。 */
function quotaTier(bucket) {
  const f = bucket?.remaining_fraction;
  const valid = typeof f === 'number' && Number.isFinite(f) && f >= 0 && f <= 1;
  const disabled = bucket?.disabled === true;
  if (!valid && !disabled) return null;
  const ms = Date.parse(bucket.reset_time);
  return {
    usedPercent: valid ? Math.round((1 - f) * 100) : null,
    // 1970（≤ 2000 年）视为「窗口未开始」；非法时间同样置空
    resetsAt: Number.isFinite(ms) && ms > 946684800000 ? new Date(ms).toISOString() : null,
    ...(disabled ? { disabled: true } : {}),
  };
}

/**
 * `agy -p /usage --output-format json` 输出 → { fiveHour, weekly, groups }；无可用 Gemini 组返回 null。
 * 主窗口取 Gemini 组（桶 id 以 gemini- 开头或组名含 Gemini）；其余组（Antigravity 内的
 * Claude/GPT 第三方模型）进 groups 作次级明细，主组不重复列出。
 */
export function parseAntigravityUsage(out) {
  const groups = out?.command?.data?.groups;
  if (out?.command?.name !== 'usage' || !Array.isArray(groups)) return null;
  const parsed = [];
  for (const g of groups.slice(0, QUOTA_GROUP_MAX)) {
    if (!Array.isArray(g?.buckets)) continue;
    const entry = { name: groupName(g.name), fiveHour: null, weekly: null, gemini: /gemini/i.test(String(g.name)) };
    for (const b of g.buckets) {
      const key = QUOTA_WINDOWS[b?.window];
      const tier = key && quotaTier(b);
      if (!tier || entry[key]) continue;
      entry[key] = tier;
      if (typeof b.id === 'string' && b.id.startsWith('gemini-')) entry.gemini = true;
    }
    if (entry.name && (entry.fiveHour || entry.weekly)) parsed.push(entry);
  }
  const main = parsed.find((g) => g.gemini);
  if (!main) return null;
  // P1.1：上游目前不输出订阅档位；预留 plan/tier/level 透传（同一 validLevel 口径：
  // 去空格非空、≤64 字符、无控制字符），按序取第一个合法值，全部非法则省略字段 ——
  // 纯空白的 plan 不会破坏摄取，也不会遮蔽合法的 tier；现有 fixture 输出不变。
  const level = [out?.command?.data?.plan, out?.command?.data?.tier, out?.command?.data?.level].find((v) => validLevel(v)) ?? null;
  return {
    fiveHour: main.fiveHour,
    weekly: main.weekly,
    groups: parsed.filter((g) => g !== main).map(({ name, fiveHour, weekly }) => ({ name, fiveHour, weekly })),
    ...(level ? { level } : {}),
  };
}

// ── 账号归属 ─────────────────────────────────────────────────────────────────
// /usage 输出不含账号身份，换账号后看板无法分辨数字属于谁。账号取自官方 CLI 自己的日志行
// `applyAuthResult: email=…`（不读 token）；只以脱敏形式离开本机。日志格式属内部实现，认不出即 null。
const LOGIN_LINE = /^I(\d\d)(\d\d) (\d\d):(\d\d):(\d\d)\.(\d{3})\d*.*applyAuthResult: email=([^,\s@]+@[^,\s]+),/gm;
// SSH 会话里的 agy 把凭据存文件，与本机钥匙串会话（采集器所用）互不同步 —— 这类日志的登录不触发重采。
const FILE_STORAGE_MARK = 'Using file-based token storage';
const LOG_HEAD_BYTES = 64 * 1024;
const LOG_TAIL_BYTES = 256 * 1024;
const ACCOUNT_RE = /^[A-Za-z0-9._%+*-]{1,80}@[A-Za-z0-9.-]{1,80}$/;

export function maskAccount(email) {
  const parts = typeof email === 'string' ? email.split('@') : [];
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [name, domain] = parts;
  const masked = `${name.length > 5 ? `${name.slice(0, 3)}***${name.slice(-2)}` : `${name.slice(0, 1)}***`}@${domain}`;
  return ACCOUNT_RE.test(masked) ? masked : null;
}

/** 日志文本里最后一次登录结果 → { account（脱敏）, at（epoch ms；日志行无年份，按本地时间推断）}。 */
export function lastAntigravityLogin(text, now = Date.now()) {
  const m = [...String(text).matchAll(LOGIN_LINE)].at(-1);
  if (!m) return null;
  const [, mon, day, h, min, sec, ms, email] = m;
  const at = new Date(new Date(now).getFullYear(), mon - 1, +day, +h, +min, +sec, +ms);
  if (at.getTime() > now + 86400000) at.setFullYear(at.getFullYear() - 1);
  const account = maskAccount(email);
  return account ? { account, at: at.getTime() } : null;
}

/** 读文件头尾（大日志只读两端，不整文件载入）。 */
function readEnds(file, size) {
  const fd = openSync(file, 'r');
  try {
    const read = (pos, len) => { const b = Buffer.alloc(len); return b.subarray(0, readSync(fd, b, 0, len, pos)).toString('utf8'); };
    if (size <= LOG_HEAD_BYTES + LOG_TAIL_BYTES) return { head: read(0, size), tail: '' };
    return { head: read(0, LOG_HEAD_BYTES), tail: read(size - LOG_TAIL_BYTES, LOG_TAIL_BYTES) };
  } finally { closeSync(fd); }
}

/** 扫 sinceMs 之后写过的 CLI 日志，取最新一次登录事件。storage:'keychain'（默认）只看本机
 *  （钥匙串）会话的日志、跳过 SSH 文件存储会话的日志；storage:'file' 反之，只看含文件存储
 *  标记的日志（SSH 换号告警用）。现有调用不传 storage，行为不变。 */
export function findAntigravityLogin(logDir, sinceMs, now = Date.now(), { storage = 'keychain' } = {}) {
  let latest = null;
  try {
    for (const name of readdirSync(logDir)) {
      if (!/^cli-.*\.log$/.test(name)) continue;
      try {
        const file = join(logDir, name);
        const st = statSync(file);
        if (st.mtimeMs < sinceMs) continue;
        const { head, tail } = readEnds(file, st.size);
        const fileStorage = head.includes(FILE_STORAGE_MARK);
        if (storage === 'keychain' ? fileStorage : !fileStorage) continue;
        const login = lastAntigravityLogin(head + tail, now);
        if (login && (!latest || login.at > latest.at)) latest = login;
      } catch { /* 单个日志读不了 → 跳过 */ }
    }
  } catch { /* 无日志目录 */ }
  return latest;
}

/** 跑一次官方 CLI 取额度快照；超时/非零退出/解析失败抛错（调用方只记日志，不影响用量同步）。
 * accountLogFile：本次查询的专用日志（用后即删），从中取得这份额度所属账号。 */
export async function fetchAntigravityQuota({ bin, execFileFn, timeoutMs = 30000, logFile, accountLogFile }) {
  const dropLog = () => { try { if (accountLogFile) rmSync(accountLogFile, { force: true }); } catch { /* 清理失败不影响结果 */ } };
  dropLog();
  logFile = accountLogFile ?? logFile;
  const args = ['-p', '/usage', '--output-format', 'json', '--print-timeout', `${Math.ceil(timeoutMs / 1000)}s`,
    ...(logFile ? ['--log-file', logFile] : [])];
  let stdout, account = null;
  try {
    stdout = await new Promise((resolve, reject) => {
      execFileFn(bin, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true }, (error, out) => (error ? reject(error) : resolve(out)));
    });
    if (accountLogFile) {
      try { account = lastAntigravityLogin(readFileSync(accountLogFile, 'utf8'))?.account ?? null; } catch { /* 无日志 → 账号未知 */ }
    }
  } finally { dropLog(); }
  let json;
  try { json = JSON.parse(String(stdout)); } catch { throw new Error('agy /usage 输出不是 JSON'); }
  const quota = parseAntigravityUsage(json);
  if (!quota) throw new Error('agy /usage 输出形态无法识别');
  return account ? { ...quota, account } : quota;
}

// disabled 桶（周额度用尽的 5h 窗口）：usedPercent 允许 null（fraction 缺失）；
// disabled 字段若出现必须是 true（boolean），否则整个 tier 拒收。
const tierOk = (t) => t === null || (t
  && (t.disabled === undefined || t.disabled === true)
  && (t.disabled === true
    ? (t.usedPercent === null || (Number.isInteger(t.usedPercent) && t.usedPercent >= 0 && t.usedPercent <= 100))
    : (Number.isInteger(t.usedPercent) && t.usedPercent >= 0 && t.usedPercent <= 100))
  && (t.resetsAt === null || (typeof t.resetsAt === 'string' && Number.isFinite(Date.parse(t.resetsAt)))));

// 订阅档位透传（P1.1 预留）：非空去空格字符串 ≤64 字符、无控制字符；缺失时省略。
// parseAntigravityUsage 与 validateAntigravityQuota 共用同一判定（plan/tier/level 同一入口）。
const LEVEL_RE = /^[^\u0000-\u001f\u007f]{1,64}$/;
const validLevel = (v) => typeof v === 'string' && v.trim() !== '' && LEVEL_RE.test(v);
const ACCOUNT_EPOCH_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;
export const validAccountEpoch = (v) => typeof v === 'string' && ACCOUNT_EPOCH_RE.test(v) && !v.includes('@');

/** 接收端校验：采集器推送的额度快照 → { fiveHour, weekly, groups, fetchedAt, level? }；非法抛错。 */
export function validateAntigravityQuota(body, now = Date.now()) {
  const q = body?.quota;
  const fetchedAt = Date.parse(body?.fetchedAt);
  const accountEpoch = body?.accountEpoch === undefined ? q?.accountEpoch : body.accountEpoch;
  const catalog = body?.modelsCatalog === undefined ? q?.modelsCatalog : body.modelsCatalog;
  if (!q || !tierOk(q.fiveHour ?? null) || !tierOk(q.weekly ?? null) || (!q.fiveHour && !q.weekly)
    || !Number.isFinite(fetchedAt) || fetchedAt > now + 300000
    || !Array.isArray(q.groups ?? []) || (q.groups ?? []).length > QUOTA_GROUP_MAX
    || !(q.groups ?? []).every((g) => typeof g?.name === 'string' && groupName(g.name) === g.name && g.name
      && tierOk(g.fiveHour ?? null) && tierOk(g.weekly ?? null))
    || !(q.level === undefined || validLevel(q.level))
    || !(accountEpoch === undefined || validAccountEpoch(accountEpoch))) throw new Error('无效额度快照');
  const tier = (t) => (t ? { usedPercent: t.usedPercent, resetsAt: t.resetsAt, ...(t.disabled === true ? { disabled: true } : {}) } : null);
  if (q.account !== undefined && !(typeof q.account === 'string' && ACCOUNT_RE.test(q.account) && q.account.includes('*'))) throw new Error('无效额度快照');
  if (catalog !== undefined && (!catalog || Object.getPrototypeOf(catalog) !== Object.prototype
    || !['fresh', 'empty', 'unavailable', 'stale'].includes(catalog.status)
    || !Array.isArray(catalog.models) || catalog.models.length > 200
    || !catalog.models.every(model => typeof model === 'string' && model.trim().length > 0 && model.length <= 128)
    || (catalog.fetchedAtMs !== undefined && (!Number.isFinite(catalog.fetchedAtMs) || catalog.fetchedAtMs < 0 || catalog.fetchedAtMs > now + 300_000))
    || (catalog.accountEpoch !== undefined && (!validAccountEpoch(catalog.accountEpoch)
      || (accountEpoch && accountEpoch !== catalog.accountEpoch))))) throw new Error('无效额度快照');
  return {
    ...(q.account ? { account: q.account } : {}), // 只收脱敏账号
    ...(accountEpoch ? { accountEpoch } : {}),
    ...(catalog ? { modelsCatalog: { status: catalog.status, models: [...catalog.models],
      ...(catalog.fetchedAtMs !== undefined ? { fetchedAtMs: catalog.fetchedAtMs } : {}),
      ...((catalog.accountEpoch ?? accountEpoch) ? { accountEpoch: catalog.accountEpoch ?? accountEpoch } : {}) } } : {}),
    ...(q.level !== undefined ? { level: q.level.trim() } : {}), // 订阅档位透传（可选）
    fiveHour: tier(q.fiveHour), weekly: tier(q.weekly),
    groups: (q.groups ?? []).map((g) => ({ name: g.name, fiveHour: tier(g.fiveHour), weekly: tier(g.weekly) })),
    fetchedAt: new Date(fetchedAt).toISOString(),
  };
}
