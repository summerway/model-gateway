// observed-quota.js — 采集器推送的订阅额度快照（目前只有 Antigravity CLI → gemini 监控位）。
//
// 纯展示数据：只保存每个 provider 的最新一份快照，供 /internal/dashboard 卡片渲染；
// 不进 QuotaProbe、不参与路由排序 / 窗口激活（与 codex-reset 预测同口径）。
// 快照落一个小 JSON 文件（进程重启后看板不空窗）；写失败只丢持久化，不影响内存快照。
// 超过 staleAfterMs 未更新 → stale:true（卡片显示「历史快照」，数据保留）。
// 另存「按需采集请求」状态机（面板刷新按钮 → 心跳 ack 下发）：request 置位 → takeRequests
// 由目标采集器认领（claim）→ 新快照 set 成功即清除；TTL 10 分钟内未兑现自动过期。
// 请求只在内存（重启即清，按钮回 idle），不落盘。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { getManifest } from '../providers/index.js';
import { normalizeObservedQuota } from '../providers/gemini/quota.js';

const GEMINI = 'gemini';
const manifest = getManifest(GEMINI);

const REQUEST_TTL_MS = 10 * 60 * 1000; // 请求未兑现（快照未到）即过期，按钮解除等待
const CLAIM_REARM_MS = 2 * 60 * 1000; // 已认领但未兑现：至少隔 2 分钟才允许重新置位（防连点轰炸采集器）

export class ObservedQuotaStore {
  /** @param {{ file?: string|null, staleAfterMs?: number, now?: () => number, geminiProviderId?: string, windowEvents?: { observeWindowReset: Function } }} [o] */
  constructor({ file = null, staleAfterMs = 45 * 60 * 1000, now = Date.now, geminiProviderId = GEMINI, windowEvents } = {}) {
    this.file = file;
    this.staleAfterMs = staleAfterMs;
    this.now = now;
    this.geminiProviderId = geminiProviderId;
    this.windowEvents = windowEvents;
    this.state = {};
    this.requests = {}; // { [providerId]: { requestedAt, claimedAt|null } }
    if (file && existsSync(file)) {
      try {
        const saved = JSON.parse(readFileSync(file, 'utf8'));
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) this.state = saved;
      } catch { /* 损坏 → 空快照，下一次推送覆盖 */ }
    }
  }

  #storageId(providerId) {
    return providerId === this.geminiProviderId ? GEMINI : providerId;
  }

  /** 记录一份已校验的快照：{ fiveHour, weekly, groups, fetchedAt }。旧于现存快照的乱序推送忽略。
   * 成功落盘即视为按需采集请求已兑现，清掉对应请求。 */
  set(providerId, snap, device = null) {
    providerId = this.#storageId(providerId);
    const prev = this.state[providerId];
    if (prev?.accountEpoch != null && !snap.accountEpoch) return false;
    const fetchedAt = Date.parse(snap.fetchedAt);
    const previousFetchedAt = Date.parse(prev?.fetchedAt);
    if (fetchedAt < previousFetchedAt || (fetchedAt === previousFetchedAt
      && snap.accountEpoch && prev?.accountEpoch && snap.accountEpoch !== prev.accountEpoch)) return false;
    const epoch = snap.accountEpoch ?? null;
    let modelsCatalog = snap.modelsCatalog ?? null;
    if (prev && (prev.accountEpoch ?? null) === epoch && (!modelsCatalog
      || (prev.modelsCatalog?.fetchedAtMs != null && modelsCatalog.fetchedAtMs != null
        && modelsCatalog.fetchedAtMs < prev.modelsCatalog.fetchedAtMs))) modelsCatalog = prev.modelsCatalog ?? null;
    this.state[providerId] = { ...snap, device, accountEpoch: epoch, modelsCatalog };
    delete this.requests[providerId];
    if (this.file) {
      try {
        mkdirSync(dirname(this.file), { recursive: true });
        writeFileSync(this.file + '.tmp', JSON.stringify(this.state), { mode: 0o600 });
        renameSync(this.file + '.tmp', this.file);
      } catch { /* 持久化失败不影响内存快照 */ }
    }
    if (this.windowEvents?.observeWindowReset) {
      const canonicalId = providerId === GEMINI ? this.geminiProviderId : providerId;
      const fetchedMs = Date.parse(snap.fetchedAt);
      const tsMs = Number.isFinite(fetchedMs) ? fetchedMs : this.now();
      for (const [windowKey, tier] of [['5h', snap.fiveHour], ['weekly', snap.weekly]]) {
        const resetAtMs = Date.parse(tier?.resetsAt);
        if (Number.isFinite(resetAtMs)) {
          this.windowEvents.observeWindowReset({ providerId: canonicalId, windowKey, resetAtMs, tsMs });
        }
      }
    }
    return true;
  }

  /** QuotaProbe.snapshot() 同构：{ [providerId]: { ok, tiers, fetchedAt, stale } }。 */
  snapshot() {
    return Object.fromEntries(Object.entries(this.state).map(([id, raw]) => [
      id === GEMINI ? this.geminiProviderId : id,
      { ...normalizeObservedQuota({ ...raw, stale: this.now() - Date.parse(raw.fetchedAt) > this.staleAfterMs }, manifest),
        accountEpoch: raw.accountEpoch ?? null, modelsCatalog: raw.modelsCatalog ?? null },
    ]));
  }

  /** 最新一份原始快照（{ fiveHour, weekly, groups, fetchedAt, account?, device?, stale }）
   *  或 null。gemini 窗口激活器取外部锚点 / 周额度抑制用——激活器读原始形态
   *  （不是 snapshot() 的看板视图），两者共用 set() 通道，不另建存储。 */
  latest(providerId, { now = this.now() } = {}) {
    const s = this.state[this.#storageId(providerId)];
    if (!s) return null;
    return { ...s, accountEpoch: s.accountEpoch ?? null, modelsCatalog: s.modelsCatalog ?? null, stale: now - Date.parse(s.fetchedAt) > this.staleAfterMs };
  }

  /** 最近一次成功推送该 provider 快照的设备名（心跳下发定向用；未知 → null）。 */
  sourceDevice(providerId) {
    return this.state[this.#storageId(providerId)]?.device ?? null;
  }

  /** 面板置位按需采集请求（幂等）：已有未兑现请求且不满足重置窗口时沿用原请求时间，
   * 防连点重置 TTL；pending 或已 claim 均算「请求在途」。返回 requestedAt ISO。 */
  request(providerId, { now = this.now() } = {}) {
    providerId = this.#storageId(providerId);
    const r = this.requests[providerId];
    const expired = !r || now - r.requestedAt > REQUEST_TTL_MS;
    const rearmed = r && r.claimedAt != null && now - r.claimedAt >= CLAIM_REARM_MS;
    if (!expired && !rearmed) return new Date(r.requestedAt).toISOString();
    this.requests[providerId] = { requestedAt: now, claimedAt: null };
    return new Date(now).toISOString();
  }

  /** 心跳侧认领：返回可下发给该采集器的 provider 列表（标记 claimed，快照到达前不重复下发）。
   * 顺带清扫过期请求。 */
  takeRequests({ now = this.now(), filter = null } = {}) {
    const out = [];
    for (const [id, r] of Object.entries(this.requests)) {
      if (now - r.requestedAt > REQUEST_TTL_MS) { delete this.requests[id]; continue; }
      if (r.claimedAt == null && (!filter || filter(id))) { r.claimedAt = now; out.push(id); }
    }
    return out;
  }

  /** 请求是否在途（pending 或 claimed 都算，未过期）→ requestedAt ISO；无则 null。 */
  pendingRequest(providerId, { now = this.now() } = {}) {
    const r = this.requests[this.#storageId(providerId)];
    if (!r || now - r.requestedAt > REQUEST_TTL_MS) return null;
    return new Date(r.requestedAt).toISOString();
  }
}
