// keychain.js — macOS 钥匙串条目修改时间（mdat）：Antigravity 的 OAuth 凭据存在钥匙串
// generic password（service=gemini，account=antigravity），换号/重新登录都会改写 mdat，
// 即使 CLI 日志里没有新的登录行。采集器把它当换号信号；只读属性，绝不取密码。

import { execFileSync } from 'node:child_process';

/**
 * 读钥匙串 generic password 条目（service/account）的修改时间。
 * @returns {string|null} mdat，形如 "20261130222801Z"；非 darwin、条目不存在
 *  （security 退出码 44）、超时或输出解析失败 → null。只读属性：参数里绝不能出现 -g / -w。
 */
export function keychainModified({ service, account, platform = process.platform, execFileSyncFn = execFileSync }) {
  if (platform !== 'darwin') return null;
  let output;
  try {
    output = execFileSyncFn('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account],
      { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null; // 条目不存在（errSecItemNotFound=44）、超时等任何失败
  }
  const match = /"mdat"<timedate>=\S+\s+"(\d{14}Z)/.exec(output);
  return match ? match[1] : null;
}
