// ssh-alert.js — SSH（文件存储）会话登录了与本机快照不同的账号时告警（11-30 事故）。
// SSH 窗口里的 agy 把凭据存文件，本机会话（herdr 终端、采集器）用钥匙串，互不同步：
// 在 SSH 窗口里换号不会影响本机会话与额度快照。检测到不一致只写日志并（可选）推一次 Bark；
// 同一事件（去重键）只推一次，Bark 失败不记去重、下一轮重试。只出现脱敏账号，不读任何凭据。

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * @param {object} o
 * @param {{ account: string, at: number }|null} o.sshLogin SSH（文件存储）会话的最新登录（账号为脱敏值）
 * @param {string|null} o.localAccount 本机最近一次额度快照的账号（脱敏值）
 * @param {number} o.localSnapshotAt 本机最近一次额度快照时刻（epoch ms）
 * @param {string} o.stateFile 去重状态文件（JSON { lastKey }）
 * @param {string} [o.barkUrl] Bark 设备推送地址；未配置时只写日志
 * @param {typeof fetch} [o.fetchFn]
 * @returns {Promise<string|null>} 告警文案；无需告警返回 null
 */
export async function checkSshLoginMismatch({ sshLogin, localAccount, localSnapshotAt, stateFile, barkUrl, fetchFn = fetch }) {
  if (!sshLogin || !localAccount || sshLogin.account === localAccount) return null;
  // 只处理本机快照之后发生的 SSH 登录（更早的是历史残留）；快照时刻未知无从判定先后
  if (!Number.isFinite(localSnapshotAt) || sshLogin.at <= localSnapshotAt) return null;
  const key = `${sshLogin.account}|${localAccount}|${sshLogin.at}`;
  let lastKey = null;
  try { lastKey = JSON.parse(readFileSync(stateFile, 'utf8')).lastKey ?? null; } catch { /* 首轮无状态 */ }
  if (lastKey === key) return null;
  const message = `SSH 会话登录了 ${sshLogin.account}，本机会话仍是 ${localAccount}；请在本机终端运行 agy 执行 /logout 后重新登录`;
  if (barkUrl) {
    let ok = false;
    try {
      const response = await fetchFn(barkUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Antigravity 账号未同步', body: message, group: 'model-gateway' }),
        signal: AbortSignal.timeout(10000),
      });
      ok = response.ok;
    } catch { /* 推送异常与失败同样处理 */ }
    if (!ok) throw new Error('Bark 推送失败'); // 错误信息不含 barkUrl；不写去重键，下一轮重试
  }
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile + '.tmp', JSON.stringify({ lastKey: key }), { mode: 0o600 });
  renameSync(stateFile + '.tmp', stateFile);
  return message;
}
