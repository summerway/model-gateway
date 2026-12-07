// store.js — 用量记录（node:sqlite）+ 查询聚合。monitor 层唯一的用量存储。
//
// 用量表（同一个 .db 文件，零 npm 依赖）：
//   usage_records — 逐条明细，保留 retentionDays（默认 90 天），超过 maxRecords 时淘汰最旧行；
//   usage_daily   — 日聚合（本地日期 × kind × client × provider × model × upstreamModel × device），
//                   长期保留，不随明细清理；热力图 / 长周期趋势读这张表。
// 写明细与 upsert 当日聚合在同一事务里。cost 不落盘——查询时按当前定价计算。
//
// kind：served = 经过网关的请求（有状态、延迟、成功率）；observed = 事后导入的订阅用量
// （Claude Code / Codex 本地会话，只有 token 计数，ok 恒为 null、不计请求数）。
// 去重规则（定位方案 2.1）：observed 的 Claude Code 只收 claude-* 模型——经网关跑 GLM 的
// 会话已由 served 记过一次，本地日志再导入就是重复计数。规则在 store 统一执行。
//
// 记录形态（record() 入参与 query() 明细出参一致）：
//   { ts, kind, device, path, client, providerId, model, upstreamModel, stream, status, ok,
//     latencyMs, usage:{input,output,cacheRead,cacheWrite}|null, reported, clientAbort?, ua?, eventId? }
//   client: 调用方归因（gateway.keys 的 app；共享 key 记 'shared'；归因上线前的历史行为 null → 未标记）；
//   ua: 仅 shared 行，User-Agent 最多 120 字符；clientAbort: 流终止标记前客户端主动断开（单列不计失败）。
//
// observed 按 eventId 幂等；同一 eventId 再次到达且各项计数更大（Claude Code 同一消息分多行写入、
// 后写的行 output 更完整）→ 原行各字段取最大值，日聚合按差值补齐。
//
// 迁移：首次打开且库为空时，若旧 usage.jsonl 存在则一次性导入，完成后改名为 .migrated（不删除）。

import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { isCodexClient } from './codex-local.js';
import { sourceByPath } from './sources/index.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const CAP_CHECK_EVERY = 500; // 每 N 次写入检查一次 maxRecords 上限

export const WINDOW_RESET_ADVANCE_MIN_MS = 60_000;
export const MIN_VALID_RESET_MS = 946_684_800_000;
export const MAX_RESET_AHEAD_MS = Object.freeze({ '5h': 48 * 3_600_000, weekly: 14 * DAY_MS, '30d': 60 * DAY_MS });
export const MAX_RESET_PAST_MS = 30 * DAY_MS;

export function isValidWindowResetMs(resetAtMs, windowKey, tsMs) {
  return Number.isSafeInteger(resetAtMs) && Object.hasOwn(MAX_RESET_AHEAD_MS, windowKey) &&
    Number.isFinite(tsMs) && resetAtMs > MIN_VALID_RESET_MS &&
    resetAtMs >= tsMs - MAX_RESET_PAST_MS && resetAtMs <= tsMs + MAX_RESET_AHEAD_MS[windowKey];
}

/** client 筛选哨兵：匹配「无 client 字段」的历史行（/usage 页「未标记」选项）。 */
export const UNMARKED_CLIENT = '__unmarked__';

/** 来源归一（与应用密钥页实体对齐）：订阅直连导入的来源并入同名 Agent——
 * claude-sub-sync → claude-code、codex-local-* → codex。只在写入归一，
 * 读侧（筛选/聚合/展示）全部自然对齐；渠道维度（providerId）不受影响。 */
export function normalizeClient(c) {
  if (c === 'claude-sub-sync') return 'claude-code';
  if (typeof c === 'string' && c.startsWith('codex-local')) return 'codex';
  return c;
}

/** 旧 JSONL / 旧调用方的 observed 判定：kind 'subscription'、claude 会话同步行。 */
function kindOf(entry) {
  if (entry.kind === 'observed' || entry.kind === 'subscription') return 'observed';
  if (entry.kind === 'served') return 'served';
  return entry.client === 'claude-sub-sync' || entry.path === 'claude-code' ? 'observed' : 'served';
}

/** observed 采集来源的默认设备：Claude Code 会话同步来自 NAS 挂载，Codex 本地来自 Mac 推送。 */
function defaultDevice(kind, entry) {
  if (kind === 'served') return 'gateway';
  if (entry.path === 'codex-local' || isCodexClient(entry.client)) return 'mac';
  return 'nas';
}

/** 去重规则由来源声明；未知历史 path 保持放行。 */
export function observedAllowed(rec) {
  if (rec.kind !== 'observed') return true;
  const source = sourceByPath(rec.path);
  return source ? source.allowModel(rec.model) : true;
}

const n = (v) => (Number.isFinite(v) ? v : 0);

/** 本地日期 YYYY-MM-DD（与 bucketStart 的本地时区口径一致）。 */
export function localDay(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS usage_records (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL, ts_ms INTEGER NOT NULL,
  kind TEXT NOT NULL, device TEXT NOT NULL,
  path TEXT, client TEXT, provider_id TEXT, model TEXT, upstream_model TEXT,
  stream INTEGER NOT NULL DEFAULT 0, status INTEGER, ok INTEGER, latency_ms INTEGER,
  has_usage INTEGER NOT NULL DEFAULT 0, reported INTEGER NOT NULL DEFAULT 0,
  input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0,
  client_abort INTEGER NOT NULL DEFAULT 0, ua TEXT, event_id TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS usage_records_ts ON usage_records (ts_ms);
-- 2026-12-01（P0-2/P0-3）：最近使用时间按维度组合单点定位（ORDER BY ts_ms DESC LIMIT 1 / MAX），
-- 取代 90 天明细全表 GROUP BY
CREATE INDEX IF NOT EXISTS usage_records_client_ts ON usage_records (client, ts_ms);
CREATE INDEX IF NOT EXISTS usage_records_kcd_ts ON usage_records (kind, client, device, ts_ms);
CREATE INDEX IF NOT EXISTS usage_records_dk_ts ON usage_records (device, kind, ts_ms);
-- 时间窗聚合覆盖索引（query / queryClients 窗口趋势）：分组与筛选列全在索引里，不回表读明细行。
-- 本机 26 万行实测 30d 聚合 187ms → 78ms（瓶颈是逐行回表，不是分组）；库体积约 +25%
CREATE INDEX IF NOT EXISTS usage_records_window_cov ON usage_records (ts_ms, kind, provider_id, client, model, upstream_model,
  ok, client_abort, has_usage, reported, input, output, cache_read, cache_write);
CREATE TABLE IF NOT EXISTS usage_daily (
  day TEXT NOT NULL, kind TEXT NOT NULL, client TEXT NOT NULL, provider_id TEXT NOT NULL,
  model TEXT NOT NULL, upstream_model TEXT NOT NULL, device TEXT NOT NULL,
  records INTEGER NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0,
  input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind, client, provider_id, model, upstream_model, device)
);
CREATE TABLE IF NOT EXISTS device_presence (
  uuid TEXT PRIMARY KEY, device TEXT, first_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL, payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS provider_window_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  window_key TEXT NOT NULL,
  reset_at_ms INTEGER NOT NULL,
  ts_ms INTEGER NOT NULL,
  ok INTEGER NOT NULL DEFAULT 1,
  meta_json TEXT,
  UNIQUE(provider_id, event_type, window_key, reset_at_ms)
);
CREATE INDEX IF NOT EXISTS idx_pwe_ok_ts_provider ON provider_window_events(ts_ms, provider_id, event_type) WHERE ok = 1;
CREATE INDEX IF NOT EXISTS idx_pwe_provider_ts ON provider_window_events(provider_id, ts_ms);
CREATE TABLE IF NOT EXISTS provider_window_baselines (
  provider_id TEXT NOT NULL,
  window_key TEXT NOT NULL,
  last_reset_at_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  pending_rebase_ms INTEGER,
  PRIMARY KEY (provider_id, window_key)
);
`;

const PRESENCE_UNBOUND_MAX = 50;

const COLS = 'ts, kind, device, path, client, provider_id, model, upstream_model, stream, status, ok, latency_ms, has_usage, reported, input, output, cache_read, cache_write, client_abort, ua, event_id';

export class UsageLog {
  /**
   * @param {object} [opts]
   * @param {string|null} [opts.file] 旧 JSONL 路径（只用于定位库文件与一次性迁移）；库默认同目录同名 .db
   * @param {string|null} [opts.dbFile] 显式库路径（缺省由 file 推导；两者都无 → 内存库）
   */
  constructor({
    file = process.env.USAGE_LOG_FILE ?? null,
    dbFile = process.env.USAGE_DB_FILE ?? null,
    maxRecords = 500_000,
    retentionDays = 90,
    now = Date.now,
  } = {}) {
    this.max = maxRecords;
    this.retentionMs = retentionDays * DAY_MS;
    this.now = now;
    this.file = file || null;
    this.dbFile = dbFile || (this.file ? this.file.replace(/\.jsonl$/, '') + '.db' : null);
    this.revision = 0;
    this._writes = 0;
    if (this.dbFile) mkdirSync(dirname(this.dbFile), { recursive: true });
    this.db = new DatabaseSync(this.dbFile ?? ':memory:');
    if (this.dbFile) this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    // 页缓存 16MB（默认 2MB：库 ~50MB 时大查询反复重读页）
    this.db.exec('PRAGMA cache_size = -16000;');
    this.db.exec(SCHEMA);
    // 建表/建索引之后再把临时排序/分组放内存：首次给存量库建索引时排序缓冲不压进容器内存（上限 768MiB）
    this.db.exec('PRAGMA temp_store = MEMORY;');
    // 新连接推荐写法（0x10002）：对缺统计的表（含刚建的索引）补 ANALYZE，查询规划能选对索引
    this.db.exec('PRAGMA optimize(0x10002);');
    this.stmt = {
      insert: this.db.prepare(`INSERT OR IGNORE INTO usage_records (ts_ms, ${COLS}) VALUES (?, ${COLS.split(',').map(() => '?').join(', ')})`),
      daily: this.db.prepare(`INSERT INTO usage_daily (day, kind, client, provider_id, model, upstream_model, device, records, requests, input, output, cache_read, cache_write)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (day, kind, client, provider_id, model, upstream_model, device) DO UPDATE SET
          records = records + excluded.records, requests = requests + excluded.requests,
          input = input + excluded.input, output = output + excluded.output,
          cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write`),
      count: this.db.prepare('SELECT COUNT(*) AS c FROM usage_records'),
      byEvent: this.db.prepare('SELECT ts_ms, kind, device, client, provider_id, model, upstream_model, has_usage, reported, input, output, cache_read, cache_write FROM usage_records WHERE event_id = ?'),
      grow: this.db.prepare('UPDATE usage_records SET has_usage = 1, reported = 1, input = ?, output = ?, cache_read = ?, cache_write = ? WHERE event_id = ?'),
      insertWindowEvent: this.db.prepare(`INSERT OR IGNORE INTO provider_window_events
        (provider_id, event_type, window_key, reset_at_ms, ts_ms, ok, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?)`),
      windowBaseline: this.db.prepare(`SELECT last_reset_at_ms, updated_ms, pending_rebase_ms
        FROM provider_window_baselines WHERE provider_id = ? AND window_key = ?`),
      insertWindowBaseline: this.db.prepare(`INSERT INTO provider_window_baselines
        (provider_id, window_key, last_reset_at_ms, updated_ms, pending_rebase_ms) VALUES (?, ?, ?, ?, NULL)`),
      setWindowBaseline: this.db.prepare(`UPDATE provider_window_baselines
        SET last_reset_at_ms = ?, updated_ms = ?, pending_rebase_ms = NULL WHERE provider_id = ? AND window_key = ?`),
      updateWindowObservation: this.db.prepare(`UPDATE provider_window_baselines
        SET updated_ms = ?, pending_rebase_ms = ? WHERE provider_id = ? AND window_key = ?`),
    };
    if (this.file) this.#migrateJsonl();
    this.cleanup();
  }

  /** 记录一条用量。entry 至少含 model；usage 为 null 表示未上报。
   *  返回新入库的记录；observed 不符合去重规则或 eventId 已存在（可能按更大计数补齐）→ null。 */
  record(entry) {
    const rec = this.#normalize(entry);
    if (!observedAllowed(rec)) return null;
    let inserted = false;
    this.#tx(() => { inserted = this.#insert(rec); });
    this.revision++;
    if (++this._writes >= CAP_CHECK_EVERY) { this._writes = 0; this.#enforceCap(); }
    return inserted ? rec : null;
  }

  /** 批量导入 observed 记录（按 eventId 幂等）。返回新入库条数。 */
  importObserved(entries) {
    const cutoff = this.now() - this.retentionMs;
    let added = 0;
    this.#tx(() => {
      for (const entry of entries) {
        const rec = this.#normalize({ ...entry, kind: 'observed' });
        if (Date.parse(rec.ts) < cutoff || !observedAllowed(rec)) continue;
        if (this.#insert(rec)) added++;
      }
    });
    if (added) { this.revision++; this.#enforceCap(); }
    return added;
  }

  /** 兼容旧名（/internal/usage/codex 接收端）。 */
  importSubscription(entries) { return this.importObserved(entries); }

  #normalize(entry) {
    const kind = kindOf(entry);
    const rec = {
      ts: entry.ts ?? new Date(this.now()).toISOString(),
      kind,
      device: typeof entry.device === 'string' && entry.device ? entry.device : defaultDevice(kind, entry),
      path: entry.path ?? null,
      client: normalizeClient(entry.client) ?? null,
      providerId: entry.providerId ?? null,
      model: entry.model,
      upstreamModel: entry.upstreamModel ?? entry.model,
      stream: entry.stream === true,
      status: kind === 'observed' ? null : entry.status ?? null,
      ok: kind === 'observed' ? null : entry.ok !== false,
      latencyMs: Number.isFinite(entry.latencyMs) ? Math.round(entry.latencyMs) : null,
      usage: entry.usage ?? null,
      reported: entry.reported === true,
    };
    if (entry.clientAbort === true) rec.clientAbort = true;
    if (rec.client === 'shared' && typeof entry.ua === 'string' && entry.ua) rec.ua = entry.ua.slice(0, 120);
    if (typeof entry.eventId === 'string' && entry.eventId) rec.eventId = entry.eventId;
    return rec;
  }

  /** 写一行明细并累加当日聚合；eventId 冲突（重复导入）→ 不写聚合，返回 false。 */
  #insert(rec) {
    const tsMs = Date.parse(rec.ts);
    if (!Number.isFinite(tsMs)) return false;
    const u = rec.usage && rec.reported ? rec.usage : null;
    const r = this.stmt.insert.run(
      tsMs, rec.ts, rec.kind, rec.device, rec.path, rec.client, rec.providerId, rec.model ?? null, rec.upstreamModel ?? null,
      rec.stream ? 1 : 0, rec.status, rec.ok == null ? null : rec.ok ? 1 : 0, rec.latencyMs,
      rec.usage ? 1 : 0, rec.reported ? 1 : 0,
      n(rec.usage?.input), n(rec.usage?.output), n(rec.usage?.cacheRead), n(rec.usage?.cacheWrite),
      rec.clientAbort ? 1 : 0, rec.ua ?? null, rec.eventId ?? null,
    );
    if (!r.changes) {
      if (rec.eventId && rec.kind === 'observed' && u) this.#growObserved(rec.eventId, u);
      return false;
    }
    this.stmt.daily.run(
      localDay(tsMs), rec.kind, rec.client ?? '', rec.providerId ?? '', rec.model ?? '', rec.upstreamModel ?? rec.model ?? '', rec.device,
      1, rec.kind === 'served' ? 1 : 0, n(u?.input), n(u?.output), n(u?.cacheRead), n(u?.cacheWrite),
    );
    return true;
  }

  /** 已有 observed 行再次到达：各计数取最大值，日聚合补差值（records/requests 不变）。 */
  #growObserved(eventId, u) {
    const old = this.stmt.byEvent.get(eventId);
    if (!old) return;
    const prev = old.has_usage && old.reported
      ? { input: Number(old.input), output: Number(old.output), cacheRead: Number(old.cache_read), cacheWrite: Number(old.cache_write) }
      : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const next = Object.fromEntries(Object.keys(prev).map((k) => [k, Math.max(prev[k], n(u[k]))]));
    const delta = Object.fromEntries(Object.keys(prev).map((k) => [k, next[k] - prev[k]]));
    if (!Object.values(delta).some((v) => v > 0)) return;
    this.stmt.grow.run(next.input, next.output, next.cacheRead, next.cacheWrite, eventId);
    this.stmt.daily.run(
      localDay(Number(old.ts_ms)), old.kind, old.client ?? '', old.provider_id ?? '', old.model ?? '', old.upstream_model ?? old.model ?? '', old.device,
      0, 0, delta.input, delta.output, delta.cacheRead, delta.cacheWrite,
    );
    this.revision++;
  }

  #tx(fn) {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }

  observeWindowReset({ providerId, windowKey, resetAtMs, tsMs = this.now(), meta = null } = {}) {
    const reset = Math.round(resetAtMs);
    if (typeof providerId !== 'string' || !providerId || !Number.isInteger(tsMs) ||
        !isValidWindowResetMs(reset, windowKey, tsMs)) {
      return { recorded: false, rejected: 'out_of_range' };
    }

    const result = this.#tx(() => {
      const prevRow = this.stmt.windowBaseline.get(providerId, windowKey);
      if (!prevRow) {
        this.stmt.insertWindowBaseline.run(providerId, windowKey, reset, tsMs);
        return { recorded: false, baselineInitialized: true };
      }

      const updated = Number(prevRow.updated_ms);
      if (tsMs < updated) return { recorded: false, rejected: 'out_of_order' };

      const previous = Number(prevRow.last_reset_at_ms);
      if (previous > tsMs + MAX_RESET_AHEAD_MS[windowKey]) {
        this.stmt.setWindowBaseline.run(reset, tsMs, providerId, windowKey);
        return { recorded: false, baselineRepaired: true };
      }

      const delta = reset - previous;
      if (delta > WINDOW_RESET_ADVANCE_MIN_MS) {
        const { changes } = this.stmt.insertWindowEvent.run(providerId, 'window_reset', windowKey, reset, tsMs, 1,
          meta === null ? null : JSON.stringify(meta));
        this.stmt.setWindowBaseline.run(reset, tsMs, providerId, windowKey);
        return { recorded: Boolean(changes) };
      }

      if (delta < -WINDOW_RESET_ADVANCE_MIN_MS) {
        if (prevRow.pending_rebase_ms != null && tsMs > updated &&
            reset >= Number(prevRow.pending_rebase_ms) - WINDOW_RESET_ADVANCE_MIN_MS) {
          this.stmt.setWindowBaseline.run(reset, tsMs, providerId, windowKey);
          return { recorded: false, baselineRebased: true };
        }
        this.stmt.updateWindowObservation.run(tsMs, reset, providerId, windowKey);
        return { recorded: false, rebasePending: true };
      }

      this.stmt.updateWindowObservation.run(tsMs, null, providerId, windowKey);
      return { recorded: false };
    });
    if (result.recorded) this.revision++;
    return result;
  }

  resetWindowBaseline(providerId) {
    this.db.prepare('DELETE FROM provider_window_baselines WHERE provider_id = ?').run(providerId);
  }

  recordWindowEvent({ providerId, eventType, windowKey, resetAtMs, tsMs = this.now(), ok = true, meta = null } = {}) {
    const reset = Math.round(resetAtMs);
    if (typeof providerId !== 'string' || !providerId || !Number.isInteger(tsMs) ||
        !Object.hasOwn(MAX_RESET_AHEAD_MS, windowKey) || !Number.isSafeInteger(reset) || reset <= 0 ||
        (eventType !== 'activation' && eventType !== 'window_reset') ||
        (eventType === 'window_reset' && !isValidWindowResetMs(reset, windowKey, tsMs))) return false;

    const { changes } = this.stmt.insertWindowEvent.run(providerId, eventType, windowKey, reset, tsMs, ok ? 1 : 0,
      meta === null ? null : JSON.stringify(meta));
    if (changes) this.revision++;
    return Boolean(changes);
  }

  queryWindowStats({ now = this.now(), providerIds = null } = {}) {
    const today = new Date(now);
    const week = new Date(now);
    const month = new Date(now);
    week.setDate(week.getDate() - (week.getDay() + 6) % 7);
    month.setDate(1);
    const todayStart = today.setHours(0, 0, 0, 0);
    const weekStart = week.setHours(0, 0, 0, 0);
    const monthStart = month.setHours(0, 0, 0, 0);
    const ids = Array.isArray(providerIds) ? providerIds : [];
    const filter = ids.length ? ` AND provider_id IN (${ids.map(() => '?').join(', ')})` : '';
    const rows = this.db.prepare(`SELECT provider_id,
      COUNT(*) FILTER (WHERE event_type = 'activation' AND ts_ms >= ?) AS todayActivations,
      COUNT(*) FILTER (WHERE event_type = 'activation' AND ts_ms >= ?) AS weekActivations,
      COUNT(*) FILTER (WHERE event_type = 'activation' AND ts_ms >= ?) AS monthActivations,
      COUNT(*) FILTER (WHERE event_type = 'window_reset' AND ts_ms >= ?) AS todayResets,
      COUNT(*) FILTER (WHERE event_type = 'window_reset' AND ts_ms >= ?) AS weekResets,
      COUNT(*) FILTER (WHERE event_type = 'window_reset' AND ts_ms >= ?) AS monthResets
      FROM provider_window_events INDEXED BY idx_pwe_ok_ts_provider WHERE ok = 1 AND ts_ms >= ? AND ts_ms <= ?${filter}
      GROUP BY provider_id`).all(todayStart, weekStart, monthStart, todayStart, weekStart, monthStart,
      Math.min(todayStart, weekStart, monthStart), now, ...ids);
    return Object.fromEntries(rows.map(({ provider_id, ...stats }) => [provider_id, stats]));
  }

  /** 超出 maxRecords → 按时间淘汰最旧明细（日聚合不受影响）。 */
  #enforceCap() {
    const over = this.size - this.max;
    if (over <= 0) return;
    this.db.prepare('DELETE FROM usage_records WHERE id IN (SELECT id FROM usage_records ORDER BY ts_ms, id LIMIT ?)').run(over);
    this.revision++;
  }

  /** 旧 usage.jsonl → 库（仅库为空时，一次性）。去重规则同样生效，跳过数打日志。 */
  #migrateJsonl() {
    if (!existsSync(this.file) || this.size > 0) return;
    let text;
    try { text = readFileSync(this.file, 'utf8'); } catch (err) {
      console.error(`[usage] migrate read failed: ${err.message}`);
      return;
    }
    const cutoff = this.now() - this.retentionMs;
    let imported = 0, bad = 0, skipped = 0, expired = 0;
    this.#tx(() => {
      for (const line of text.split('\n')) {
        if (!line) continue;
        let raw;
        try { raw = JSON.parse(line); } catch { bad++; continue; }
        const rec = this.#normalize(raw);
        if (!observedAllowed(rec)) { skipped++; continue; }
        if (Date.parse(rec.ts) < cutoff) { expired++; continue; }
        if (this.#insert(rec)) imported++;
      }
    });
    this.#enforceCap();
    try { renameSync(this.file, `${this.file}.migrated`); } catch (err) {
      console.error(`[usage] migrate rename failed: ${err.message}`);
    }
    console.log(`[usage] migrated ${imported} record(s) from ${this.file} → ${this.dbFile}`
      + ` (observed non-claude skipped: ${skipped}, expired: ${expired}, corrupt: ${bad})`);
  }

  /** 按保留期清理明细（boot 时与每日定时调用）。返回删除条数。 */
  cleanup() {
    const cutoff = this.now() - this.retentionMs;
    const { changes } = this.db.prepare('DELETE FROM usage_records WHERE ts_ms < ?').run(cutoff);
    if (changes) { this.revision++; this.db.exec('PRAGMA optimize;'); }
    return Number(changes);
  }

  /** 窗口内明细（按时间升序），转回记录形态。 */
  #rows(where, params) {
    return this.db.prepare(`SELECT ${COLS} FROM usage_records WHERE ${where} ORDER BY ts_ms, id`).all(...params).map(toRec);
  }

  /** client 筛选 SQL 片段（UNMARKED 哨兵 / codex-local 分组 / 精确值）。 */
  #clientClause(client, params) {
    if (!client) return '';
    if (client === UNMARKED_CLIENT) return " AND (client IS NULL OR client = '')";
    if (client === 'codex-local') return " AND client LIKE 'codex-local-%'";
    params.push(client);
    return ' AND client = ?';
  }

  /** provider 篮选 SQL 片段；支持数组（渠道归并口径，如 OpenAI = codex + codex-local）。 */
  #providerClause(provider, params) {
    if (!provider) return '';
    const ids = Array.isArray(provider) ? provider.filter(Boolean) : [provider];
    if (!ids.length) return '';
    if (ids.length === 1) { params.push(ids[0]); return ' AND provider_id = ?'; }
    params.push(...ids);
    return ` AND provider_id IN (${ids.map(() => '?').join(',')})`;
  }

  /**
   * 聚合查询。
   * @param {object} q — { provider, model, client, kind, status, from: Date, to: Date, unit: 'hour'|'day',
   *                      logLimit, priceOf: (rec) => number|null }
   *                    client 传 UNMARKED_CLIENT 哨兵 → 匹配无 client 的历史行；
   *                    kind 'served' | 'observed' → 只看一类；
   *                    status='abort' → 仅 logs 池过滤出客户端中断行（totals/buckets 口径不变）。
   *                    priceOf 须对 usage 可加（线性）：聚合在 SQL 里按（时间槽 × 模型 × 状态）分组求和，
   *                    priceOf 收到的是分组合成记录 { kind, model, upstreamModel, usage:分组求和, records }，
   *                    返回值计入 cost，costKnown 按分组行数累加；logs 明细仍逐条调用。
   * @returns { totals, buckets, logs, models } — buckets 含 from→to 全量空桶（图表连续轴）。
   *
   * 2026-12-01：聚合下推到 SQL（docs/plan/2026-12-01-dashboard-load-perf.md P0-1）——JS 侧对象数
   * 与窗口明细行数无关（旧实现逐行物化，NAS 上 7d 窗口 13 万行 17s+、内存 +350MiB）。
   * cost 口径：分组求和后计价、最终 round6（旧实现逐行 round6 再累加），与 usage_daily 系页面一致。
   */
  query(q = {}) {
    const { provider = null, model = null, client = null, kind = null, status = null } = q;
    const from = q.from instanceof Date ? q.from.getTime() : Date.parse(q.from);
    const to = q.to instanceof Date ? q.to.getTime() : Date.parse(q.to);
    const unit = q.unit === 'day' ? 'day' : 'hour';
    const logLimit = Number.isFinite(q.logLimit) ? q.logLimit : 50;
    const priceOf = typeof q.priceOf === 'function' ? q.priceOf : () => null;

    const params = [from, to];
    let where = 'ts_ms >= ? AND ts_ms < ?';
    where += this.#providerClause(provider, params);
    if (model) { where += ' AND model = ?'; params.push(model); }
    if (kind === 'served' || kind === 'observed') { where += ' AND kind = ?'; params.push(kind); }
    where += this.#clientClause(client, params);

    const slotMs = slotMsFor(from, to);
    const groups = this.db.prepare(`SELECT ts_ms / ${slotMs} AS slot, kind, model, upstream_model, ok, client_abort, has_usage, reported,
        COUNT(*) AS n, SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write,
        MIN(ts_ms) AS first_ms
      FROM usage_records WHERE ${where}
      GROUP BY slot, kind, model, upstream_model, ok, client_abort, has_usage, reported`).all(...params);

    const totals = {
      requests: 0, ok: 0, failed: 0, clientAborts: 0, unreported: 0,
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, cost: 0, costKnown: 0,
    };
    const bucketMap = new Map(); // bucketStartTs → sums
    const modelFirst = new Map(); // 展示模型 → 窗口内首次出现时间（保持旧实现「按出现先后」的顺序）
    for (const g of groups) {
      const cnt = Number(g.n);
      // observed 只有 token 计数：不计请求数、成功率；客户端中断单列，不计失败
      const observed = g.kind === 'observed';
      const ok = g.ok === 1;
      if (observed) totals.subscriptionRecords = (totals.subscriptionRecords ?? 0) + cnt;
      else totals.requests += cnt;
      if (!observed && ok) totals.ok += cnt;
      else if (!observed && g.client_abort === 1) totals.clientAborts += cnt;
      else if (!observed) totals.failed += cnt;
      const hasUsage = g.has_usage === 1;
      const reported = g.reported === 1;
      if (ok && (!hasUsage || !reported)) totals.unreported += cnt; // 只描述成功请求里上游没报 usage 的部分
      const u = hasUsage
        ? { input: Number(g.input), output: Number(g.output), cacheRead: Number(g.cache_read), cacheWrite: Number(g.cache_write) }
        : null;
      if (u && reported) {
        totals.input += u.input;
        totals.output += u.output;
        totals.cacheRead += u.cacheRead;
        totals.cacheWrite += u.cacheWrite;
      }
      const shown = g.upstream_model ?? g.model;
      const firstMs = Number(g.first_ms);
      if (!modelFirst.has(shown) || firstMs < modelFirst.get(shown)) modelFirst.set(shown, firstMs);
      const c = u ? priceOf({ kind: g.kind, model: g.model, upstreamModel: g.upstream_model, usage: u, reported, records: cnt }) : null;
      if (typeof c === 'number') {
        totals.cost += c;
        totals.costKnown += cnt;
      }
      const b = bucketStart(Number(g.slot) * slotMs, unit);
      let agg = bucketMap.get(b);
      if (!agg) {
        agg = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
        bucketMap.set(b, agg);
      }
      if (observed) agg.usageOnly = true;
      else agg.requests += cnt;
      if (u && reported) {
        agg.input += u.input;
        agg.output += u.output;
        agg.cacheRead += u.cacheRead;
        agg.cacheWrite += u.cacheWrite;
      }
      if (typeof c === 'number') agg.cost += c;
    }
    totals.tokens = totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
    totals.cost = round6(totals.cost);

    // 全量空桶补齐（from 到 to，含端点；查询窗口通常 1 天/7 天/30 天，桶数有界）
    const buckets = [];
    const step = unit === 'hour' ? 60 * 60 * 1000 : DAY_MS;
    for (let b = bucketStart(from, unit); b < to; b += step) {
      const agg = bucketMap.get(b) ?? { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
      buckets.push({
        t: new Date(b).toISOString(),
        requests: agg.requests,
        ...(agg.usageOnly ? { usageOnly: true } : {}),
        input: agg.input,
        output: agg.output,
        cacheRead: agg.cacheRead,
        cacheWrite: agg.cacheWrite,
        cost: round6(agg.cost),
      });
    }

    // status=abort 只影响明细池（页面上「仅看中断」）：聚合口径与图表不变，徽标/汇总仍按全量算。
    // 明细只取最新 logLimit 条（ts_ms 索引倒序 + LIMIT），新的在前。
    const logWhere = status === 'abort' ? `${where} AND client_abort = 1` : where;
    const logs = logLimit > 0
      ? this.db.prepare(`SELECT ${COLS} FROM usage_records WHERE ${logWhere} ORDER BY ts_ms DESC, id DESC LIMIT ?`)
        .all(...params, logLimit).map(toRec).map((r) => ({ ...r, cost: priceOf(r) }))
      : [];
    const models = [...modelFirst.entries()].sort((a, b) => a[1] - b[1]).map(([m]) => m);
    return { totals, buckets, logs, models };
  }

  /** client 最近一条明细的 ts（ts_ms ≥ since；可叠加 provider/model 筛选）。client 为 null/'' 时
   *  分别按 IS NULL 与 = '' 各取一次再比较——两次都是 (client, ts_ms) 索引倒序单点定位。 */
  #lastTsOfClient(client, since, filter, filterParams) {
    const one = (cond, args) => this.db.prepare(`SELECT ts, ts_ms FROM usage_records
      WHERE ${cond} AND ts_ms >= ?${filter} ORDER BY ts_ms DESC LIMIT 1`).get(...args, since, ...filterParams);
    const rows = client ? [one('client = ?', [client])] : [one('client IS NULL', []), one("client = ''", [])];
    const best = rows.filter(Boolean).sort((a, b) => Number(b.ts_ms) - Number(a.ts_ms))[0];
    return best ? best.ts : null;
  }

  /**
   * 按调用方（client）聚合：/usage 页「来源分布」——每来源当日汇总 + 所选窗口累计(total)
   * + 全保留期累计(totalAll，筛选下拉稳定用) + 查询窗口内的请求/token 趋势桶。
   * 不受 client 筛选影响（返回全部来源）；provider/model 筛选照常生效。
   * @param {object} q — { provider, model, from: Date, to: Date, unit: 'hour'|'day' }
   * @returns { client, lastSeen, today:{requests,tokens}, total:{requests,tokens},
   *            totalAll:{requests,tokens}, buckets:[{t,requests,tokens}] }[]
   *          按 total.tokens 降序；历史空 client 行的 client 为 null。
   *
   * 2026-12-01（P0-2）：totalAll / today 改读 usage_daily（日聚合，行数与明细无关；tokens 同为
   * reported 口径）；totalAll 起点为保留期起点所在的本地日（比毫秒级 cutoff 最多多算半天，只用于
   * 下拉稳定）；lastSeen 按 client 走 (client, ts_ms) 索引单点定位；窗口趋势在 SQL 里按时间槽分组。
   */
  queryClients(q = {}) {
    const { provider = null, model = null } = q;
    const from = q.from instanceof Date ? q.from.getTime() : Date.parse(q.from);
    const to = q.to instanceof Date ? q.to.getTime() : Date.parse(q.to);
    const unit = q.unit === 'day' ? 'day' : 'hour';
    const now = this.now();
    const today = localDay(now);
    const cutoff = now - this.retentionMs;

    const params = [];
    let filter = '';
    filter += this.#providerClause(provider, params);
    if (model) { filter += ' AND model = ?'; params.push(model); }

    const byClient = new Map(); // client(null=未标记) → 汇总
    const entry = (client) => {
      const key = client || null;
      let c = byClient.get(key);
      if (!c) {
        c = { today: { requests: 0, tokens: 0 }, total: { requests: 0, tokens: 0 }, totalAll: { requests: 0, tokens: 0 }, lastSeen: null, buckets: new Map() };
        byClient.set(key, c);
      }
      return c;
    };
    const dayTok = 'input + output + cache_read + cache_write';
    const dailyRows = this.db.prepare(`SELECT client, SUM(requests) AS requests, SUM(${dayTok}) AS tokens,
        MAX(kind = 'observed') AS usageOnly,
        SUM(CASE WHEN day = ? THEN requests ELSE 0 END) AS today_requests,
        SUM(CASE WHEN day = ? THEN ${dayTok} ELSE 0 END) AS today_tokens
      FROM usage_daily WHERE day >= ?${filter} GROUP BY client`).all(today, today, localDay(cutoff), ...params);
    for (const row of dailyRows) {
      const c = entry(row.client);
      c.totalAll.requests += Number(row.requests);
      c.totalAll.tokens += Number(row.tokens);
      c.today.requests += Number(row.today_requests);
      c.today.tokens += Number(row.today_tokens);
      if (row.usageOnly) { c.totalAll.usageOnly = true; c.total.usageOnly = true; c.today.usageOnly = true; }
    }

    const tokensExpr = 'CASE WHEN has_usage = 1 AND reported = 1 THEN input + output + cache_read + cache_write ELSE 0 END';
    const slotMs = slotMsFor(from, to);
    const windowRows = this.db.prepare(`SELECT client, ts_ms / ${slotMs} AS slot, SUM(kind = 'served') AS requests, SUM(${tokensExpr}) AS tokens
      FROM usage_records WHERE ts_ms >= ? AND ts_ms < ?${filter} GROUP BY client, slot`).all(from, to, ...params);
    for (const row of windowRows) {
      const c = entry(row.client);
      const request = Number(row.requests), tokens = Number(row.tokens);
      c.total.requests += request;
      c.total.tokens += tokens;
      const b = bucketStart(Number(row.slot) * slotMs, unit);
      let agg = c.buckets.get(b);
      if (!agg) { agg = { requests: 0, tokens: 0 }; c.buckets.set(b, agg); }
      agg.requests += request;
      agg.tokens += tokens;
    }
    // 与旧口径一致：只列保留期内明细里仍有行的来源——日聚合里有、明细已被 maxRecords 淘汰或只落在
    // cutoff 所在日 00:00~cutoff 之间的来源（lastSeen 查不到）不列出
    for (const [client, c] of byClient) {
      c.lastSeen = this.#lastTsOfClient(client, cutoff, filter, params);
      if (c.lastSeen === null) byClient.delete(client);
    }

    // 全量空桶补齐（与 query() 同口径，图表连续轴）
    const step = unit === 'hour' ? 60 * 60 * 1000 : DAY_MS;
    const bucketTs = [];
    for (let b = bucketStart(from, unit); b < to; b += step) bucketTs.push(b);
    return [...byClient.entries()]
      .map(([client, c]) => ({
        client,
        lastSeen: c.lastSeen,
        today: c.today,
        total: c.total,
        totalAll: c.totalAll,
        buckets: bucketTs.map((b) => {
          const agg = c.buckets.get(b);
          return { t: new Date(b).toISOString(), requests: agg?.requests ?? 0, ...(c.totalAll.usageOnly ? { usageOnly: true } : {}), tokens: agg?.tokens ?? 0 };
        }),
      }))
      .sort((a, b) => b.total.tokens - a.total.tokens || b.total.requests - a.total.requests);
  }

  /**
   * 应用密钥页用的轻量来源视图：保留期内每个 client 的今日请求/token（usage_daily）+ 最近一条明细时间。
   * 不算窗口趋势与全期累计（/internal/keys 用不到）。client 为 null = 历史未标记。
   * @returns {{ client, lastSeen, today:{requests,tokens} }[]}
   */
  clientsToday() {
    const now = this.now();
    const cutoff = now - this.retentionMs;
    const today = localDay(now);
    const rows = this.db.prepare(`SELECT client,
        SUM(CASE WHEN day = ? THEN requests ELSE 0 END) AS requests,
        SUM(CASE WHEN day = ? THEN input + output + cache_read + cache_write ELSE 0 END) AS tokens,
        MAX(kind = 'observed') AS usageOnly
      FROM usage_daily WHERE day >= ? GROUP BY client`).all(today, today, localDay(cutoff));
    return rows.map((r) => ({
      client: r.client || null,
      lastSeen: this.#lastTsOfClient(r.client || null, cutoff, '', []),
      today: { requests: Number(r.requests), tokens: Number(r.tokens), ...(r.usageOnly ? { usageOnly: true } : {}) },
    })).filter((c) => c.lastSeen !== null); // 同 queryClients：明细已无行的来源不列出
  }

  /**
   * 日聚合查询（长期保留，热力图 / 长周期趋势）。from/to 为本地日期 YYYY-MM-DD（含两端）。
   * @returns {{ day, kind, client, providerId, model, upstreamModel, device, records, requests,
   *            usage:{input,output,cacheRead,cacheWrite} }[]} 按 day 升序；空字符串维度还原为 null。
   */
  queryDaily({ from, to, kind = null, client = null, provider = null, model = null, device = null } = {}) {
    const params = [from, to];
    let where = 'day >= ? AND day <= ?';
    if (kind === 'served' || kind === 'observed') { where += ' AND kind = ?'; params.push(kind); }
    if (client === UNMARKED_CLIENT) where += " AND client = ''";
    else if (client === 'codex-local') where += " AND client LIKE 'codex-local-%'";
    else if (client) { where += ' AND client = ?'; params.push(client); }
    if (provider) where += this.#providerClause(provider, params);
    if (model) { where += ' AND model = ?'; params.push(model); }
    if (device) { where += ' AND device = ?'; params.push(device); }
    return this.db.prepare(`SELECT * FROM usage_daily WHERE ${where} ORDER BY day`).all(...params).map((r) => ({
      day: r.day, kind: r.kind, client: r.client || null, providerId: r.provider_id || null,
      model: r.model || null, upstreamModel: r.upstream_model || null, device: r.device,
      records: Number(r.records), requests: Number(r.requests),
      usage: { input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cache_read), cacheWrite: Number(r.cache_write) },
    }));
  }

  /**
   * 某 observed 来源近 days 天实际用过的模型（按 tokens 降序，日聚合表，只读）——
   * 供无配置模型清单的订阅监控位（gemini）展示模型节点。
   * @returns {string[]}
   */
  observedModels({ client, days = 30, now = Date.now() } = {}) {
    return this.db.prepare(`SELECT model, SUM(input + output + cache_read + cache_write) AS tok FROM usage_daily
      WHERE kind = 'observed' AND client = ? AND day >= ? AND model != '' GROUP BY model ORDER BY tok DESC, model`)
      .all(client, localDay(now - (days - 1) * 864e5)).map((r) => r.model);
  }

  /**
   * 采集设备状态：/internal/usage/devices 设备条 —— 每 device × kind 最近一条记录的时间
   * 与近 7 天记录数（usage_records，只读；明细保留期内可见）。
   * @returns {{ device, kind, lastSeen, records7d }[]} 按 lastSeen 降序；
   *          lastSeen 为最近一条记录的 ts（ISO 字符串）。
   */
  queryDevices() {
    // 2026-12-01（P0-3）：组合集取自 usage_daily（保留期内），每组走 (device, kind, ts_ms) 索引
    // 单点取最近一条 + 范围计数，不再对明细全表 GROUP BY；明细已被淘汰的组合不列出（同旧口径）
    const now = this.now();
    const since7d = now - 7 * DAY_MS;
    const last = this.db.prepare('SELECT ts, ts_ms FROM usage_records WHERE device = ? AND kind = ? ORDER BY ts_ms DESC LIMIT 1');
    const count = this.db.prepare('SELECT COUNT(*) AS c FROM usage_records WHERE device = ? AND kind = ? AND ts_ms >= ?');
    return this.db.prepare('SELECT DISTINCT device, kind FROM usage_daily WHERE day >= ?').all(localDay(now - this.retentionMs))
      .map(({ device, kind }) => {
        const row = last.get(device, kind);
        return row ? { device, kind, lastSeen: row.ts, lastMs: Number(row.ts_ms), records7d: Number(count.get(device, kind, since7d).c) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.lastMs - a.lastMs)
      .map(({ lastMs, ...r }) => r);
  }

  /**
   * 设备心跳（MG27，只读观测）：按硬件 UUID upsert 最近一次载荷；device = 设备 token 绑定名（入网 key → null）。
   * 只保留最近一次心跳 + 首次出现时间，不入 usage_records / usage_daily。
   */
  upsertPresence({ uuid, device = null, payload }) {
    const ms = this.now();
    // 防冒用：已由某设备 token 绑定的行，只接受同一设备 token 的心跳（入网 key / 其他 token → 拒绝）
    const row = this.db.prepare('SELECT device FROM device_presence WHERE uuid = ?').get(uuid);
    if (row?.device && row.device !== device) return { ok: false, reason: 'uuid_bound' };
    if (!row) {
      // 未绑定（入网）行有上限：先清 7 天无心跳的，仍满则拒绝新行，防随机 UUID 灌表
      this.db.prepare('DELETE FROM device_presence WHERE device IS NULL AND last_ms < ?').run(ms - 7 * DAY_MS);
      if (device === null && Number(this.db.prepare('SELECT COUNT(*) AS c FROM device_presence WHERE device IS NULL').get().c) >= PRESENCE_UNBOUND_MAX) {
        return { ok: false, reason: 'too_many_unregistered' };
      }
    }
    this.db.prepare(`INSERT INTO device_presence (uuid, device, first_ms, last_ms, payload) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (uuid) DO UPDATE SET device = excluded.device, last_ms = excluded.last_ms, payload = excluded.payload`)
      .run(uuid, device, ms, ms, JSON.stringify(payload ?? {}));
    return { ok: true };
  }

  /** @returns {{ uuid, device, firstSeen, lastSeen, lastMs, payload }[]} 按 lastSeen 降序 */
  listPresence() {
    return this.db.prepare('SELECT * FROM device_presence ORDER BY last_ms DESC').all().map((r) => ({
      uuid: r.uuid, device: r.device ?? null, firstSeen: new Date(Number(r.first_ms)).toISOString(),
      lastSeen: new Date(Number(r.last_ms)).toISOString(), lastMs: Number(r.last_ms), payload: JSON.parse(r.payload),
    }));
  }

  /**
   * 设备改名迁移（MG27：历史 device='mac' → 'macbook'）：明细直接改名；日聚合把旧名行并入新名行
   * （同主键累加）再删除旧名行；同一事务。dryRun 只返回受影响行数。幂等：旧名无行时为 0。
   */
  renameDevice(from, to, { dryRun = false } = {}) {
    const count = (table) => Number(this.db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE device = ?`).get(from).c);
    const result = { records: count('usage_records'), daily: count('usage_daily') };
    if (dryRun || (!result.records && !result.daily)) return result;
    this.db.exec('BEGIN');
    try {
      this.db.prepare('UPDATE usage_records SET device = ? WHERE device = ?').run(to, from);
      this.db.prepare(`INSERT INTO usage_daily (day, kind, client, provider_id, model, upstream_model, device, records, requests, input, output, cache_read, cache_write)
        SELECT day, kind, client, provider_id, model, upstream_model, ?, records, requests, input, output, cache_read, cache_write FROM usage_daily WHERE device = ?
        ON CONFLICT (day, kind, client, provider_id, model, upstream_model, device) DO UPDATE SET
          records = records + excluded.records, requests = requests + excluded.requests,
          input = input + excluded.input, output = output + excluded.output,
          cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write`).run(to, from);
      this.db.prepare('DELETE FROM usage_daily WHERE device = ?').run(from);
      this.db.exec('COMMIT');
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
    this.revision++;
    return result;
  }

  /**
   * 历史经网关用量回填设备（设备注册表上线前 served 一律记 device='gateway'）：按规则把
   * `kind='served' AND device='gateway' AND client=?`（可选 ts < before）改归 device。
   * 明细直接改；日聚合：before 当天之前的整行并入（含明细已过 90 天清理的长期行），before 当天
   * 按明细重算拆分。同一事务；dryRun 只报行数；幂等（再跑为 0）。
   * @param {{ client: string, device: string, before?: string|null }[]} rules
   */
  assignServedDevice(rules, { dryRun = false } = {}) {
    const report = [];
    const daySum = `SUM(1) AS records, SUM(1) AS requests,
      SUM(CASE WHEN has_usage = 1 AND reported = 1 THEN input ELSE 0 END) AS input,
      SUM(CASE WHEN has_usage = 1 AND reported = 1 THEN output ELSE 0 END) AS output,
      SUM(CASE WHEN has_usage = 1 AND reported = 1 THEN cache_read ELSE 0 END) AS cache_read,
      SUM(CASE WHEN has_usage = 1 AND reported = 1 THEN cache_write ELSE 0 END) AS cache_write`;
    const upsert = this.db.prepare(`INSERT INTO usage_daily (day, kind, client, provider_id, model, upstream_model, device, records, requests, input, output, cache_read, cache_write)
      VALUES (?, 'served', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (day, kind, client, provider_id, model, upstream_model, device) DO UPDATE SET
        records = records + excluded.records, requests = requests + excluded.requests,
        input = input + excluded.input, output = output + excluded.output,
        cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write`);
    const run = () => {
      for (const { client, device, before = null } of rules) {
        const beforeMs = before ? Date.parse(before) : Number.MAX_SAFE_INTEGER;
        const cutDay = before ? localDay(beforeMs) : null;
        const recWhere = "kind = 'served' AND device = 'gateway' AND client = ? AND ts_ms < ?";
        const records = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM usage_records WHERE ${recWhere}`).get(client, beforeMs).c);
        const dayWhere = "kind = 'served' AND device = 'gateway' AND client = ?" + (cutDay ? ' AND day < ?' : '');
        const dayArgs = cutDay ? [client, cutDay] : [client];
        const daily = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM usage_daily WHERE ${dayWhere}`).get(...dayArgs).c);
        report.push({ client, device, before, records, daily });
        if (dryRun) continue;
        // 截止日当天：按明细重算出要搬走的部分（先算，再改明细）
        const split = cutDay ? this.db.prepare(`SELECT provider_id, model, upstream_model, ${daySum} FROM usage_records
          WHERE ${recWhere} AND ts_ms >= ? GROUP BY provider_id, model, upstream_model`).all(client, beforeMs, Date.parse(`${cutDay}T00:00:00`)) : [];
        this.db.prepare(`UPDATE usage_records SET device = ? WHERE ${recWhere}`).run(device, client, beforeMs);
        this.db.prepare(`INSERT INTO usage_daily (day, kind, client, provider_id, model, upstream_model, device, records, requests, input, output, cache_read, cache_write)
          SELECT day, kind, client, provider_id, model, upstream_model, ?, records, requests, input, output, cache_read, cache_write FROM usage_daily WHERE ${dayWhere}
          ON CONFLICT (day, kind, client, provider_id, model, upstream_model, device) DO UPDATE SET
            records = records + excluded.records, requests = requests + excluded.requests,
            input = input + excluded.input, output = output + excluded.output,
            cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write`).run(device, ...dayArgs);
        this.db.prepare(`DELETE FROM usage_daily WHERE ${dayWhere}`).run(...dayArgs);
        for (const r of split) {
          const v = [r.records, r.requests, r.input, r.output, r.cache_read, r.cache_write].map(Number);
          upsert.run(cutDay, client, r.provider_id ?? '', r.model ?? '', r.upstream_model ?? r.model ?? '', device, ...v);
          upsert.run(cutDay, client, r.provider_id ?? '', r.model ?? '', r.upstream_model ?? r.model ?? '', 'gateway', ...v.map((x) => -x));
        }
        this.db.prepare("DELETE FROM usage_daily WHERE device = 'gateway' AND records <= 0").run();
      }
    };
    if (dryRun) run();
    else { this.#tx(run); this.revision++; }
    return report;
  }

  /** served 最近使用时间按 client × device（密钥页 agent × 设备 key 各自的「最近使用」）。 */
  lastServedByClientDevice() {
    // 2026-12-01（P0-3）：组合集取自 usage_daily（空 client 存 ''，明细里可能是 NULL 或 ''），
    // 每组走 (kind, client, device, ts_ms) 索引取 MAX，不再对明细全表 GROUP BY
    const maxOf = (cond, args) => this.db.prepare(`SELECT MAX(ts_ms) AS ms FROM usage_records WHERE kind = 'served' AND ${cond} AND device = ?`).get(...args).ms;
    const out = [];
    for (const { client, device } of this.db.prepare("SELECT DISTINCT client, device FROM usage_daily WHERE kind = 'served' AND day >= ?")
      .all(localDay(this.now() - this.retentionMs))) {
      const hits = client
        ? [[client, maxOf('client = ?', [client, device])]]
        : [[null, maxOf('client IS NULL', [device])], ['', maxOf("client = ''", [device])]];
      for (const [c, ms] of hits) if (ms != null) out.push({ client: c, device, lastSeen: new Date(Number(ms)).toISOString() });
    }
    return out;
  }

  get size() {
    return Number(this.stmt.count.get().c);
  }

  /** 全部明细（时间升序）——诊断与测试用，生产查询走 query()/queryClients()。 */
  get buf() {
    return this.#rows('1 = 1', []);
  }

  close() {
    try { this.db.exec('PRAGMA optimize;'); } catch { /* 关闭前顺手更新统计，失败不影响关闭 */ }
    this.db.close();
  }
}

/** 库行 → 记录形态（与 record() 入参一致）。 */
function toRec(row) {
  const rec = {
    ts: row.ts,
    kind: row.kind,
    device: row.device,
    path: row.path,
    client: row.client,
    providerId: row.provider_id,
    model: row.model,
    upstreamModel: row.upstream_model,
    stream: row.stream === 1,
    status: row.status,
    ok: row.ok == null ? null : row.ok === 1,
    latencyMs: row.latency_ms,
    usage: row.has_usage ? { input: Number(row.input), output: Number(row.output), cacheRead: Number(row.cache_read), cacheWrite: Number(row.cache_write) } : null,
    reported: row.reported === 1,
  };
  if (row.client_abort) rec.clientAbort = true;
  if (row.ua) rec.ua = row.ua;
  if (row.event_id) rec.eventId = row.event_id;
  return rec;
}

/** SQL 分组时间槽：窗口两端的本地时区偏移都是整小时 → 1h 槽（本地整点与 UTC 整点重合）；
 *  否则 15min 槽（UTC+5:30 / +5:45 等），槽起点再经 bucketStart 折进本地小时 / 本地日桶。 */
function slotMsFor(from, to) {
  const whole = (t) => new Date(t).getTimezoneOffset() % 60 === 0;
  return whole(from) && whole(to) ? 3_600_000 : 900_000;
}

/** 桶起点（本地时区）：hour → 整点；day → 当日 00:00。 */
export function bucketStart(ts, unit) {
  const d = new Date(ts);
  d.setMinutes(0, 0, 0);
  if (unit === 'day') d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function round6(v) {
  return Math.round(v * 1e6) / 1e6;
}
