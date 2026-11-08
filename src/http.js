// http.js — gateway / ops / monitor 三层共用的 HTTP 小工具：读体、JSON/HTML 响应、
// 鉴权 key 提取、内网判定。

import { UpstreamError } from './gateway/fallback/engine.js';

/** 分层路由未命中哨兵：ops / monitor 路由函数返回它表示「不是本层的路径」。 */
export const NOT_HANDLED = Symbol('not-handled');

/** Extract gateway key from request headers. */
export function extractKey(req) {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7);
  const xKey = req.headers['x-api-key'];
  return typeof xKey === 'string' ? xKey : undefined;
}

export function isInternalRequest(req) {
  if (req.mgAuthorized === true) return true;
  // /internal/* — allowed from loopback/private addresses only (default).
  const remote = req.socket.remoteAddress ?? '';
  return remote === '::1' || remote === '::ffff:127.0.0.1' || remote === '127.0.0.1' ||
    remote.startsWith('::ffff:10.') || remote.startsWith('::ffff:192.168.') ||
    /^::ffff:172\.(1[6-9]|2\d|3[01])\./.test(remote) || remote.startsWith('10.') ||
    remote.startsWith('192.168.') || /^172\.(1[6-9]|2\d|3[01])\./.test(remote);
}

/** 模型入口统一请求体上限（2026-11-08 PPT2 多图会话事故：pi 全量重发 37.7MB 撞 32MB，
 *  超限走 req.destroy() 裸 RST → NPM 只能回 502 openresty HTML，pi 不识别无限重试。
 *  修订：上限 32→64MB（≈42 张 1.2MB 图），超限回 413 + request_too_large 语义——
 *  pi 的 isContextOverflow 匹配该词，会触发自动 compact 重试而不是盲重试。） */
export const MODEL_BODY_LIMIT = 64 * 1024 * 1024;

/** 软阈值（75%）：超过即记 body_near_limit 事件（趋势预警），不影响请求本身。 */
export const MODEL_BODY_LIMIT_SOFT = 48 * 1024 * 1024;

/** 粗估 inline data-url 图片数（跨 chunk 边界的匹配可能漏计，作诊断量足够）。
 *  入参兼容单 Buffer 或 chunk 数组。 */
export function countDataUrlImages(input) {
  const chunks = Array.isArray(input) ? input : [input];
  let n = 0;
  for (const c of chunks) {
    let i = 0;
    while ((i = c.indexOf('data:image/', i)) !== -1) { n++; i += 10; }
  }
  return n;
}

/** Read the full request body (JSON endpoints only; size-capped).
 *  超限不 destroy 裸断：reject 413 后静默排空剩余 body（上限 2×limit，防慢速
 *  挂死），让 413 JSON 能真正送达客户端；排空超量才兜底 destroy。 */
export function readBody(req, limit = MODEL_BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    let overflowed = false;
    let drained = 0;
    req.on('data', (c) => {
      if (overflowed) {
        // 已超限：丢掉后续数据不缓存；客户端/反代通常收到 413 会停发
        drained += c.length;
        if (drained > limit * 2) {
          // 排空超量仍没发完（慢速发送方）→ 兜底断连，此时响应大概率已发出
          req.destroy();
        }
        return;
      }
      size += c.length;
      if (size > limit) {
        overflowed = true;
        settled = true;
        const images = countDataUrlImages(chunks);
        chunks.length = 0; // 释放已缓冲的最多 64MB，降低内存峰值
        reject(new UpstreamError(
          `request_too_large: request body ${(size / 1048576).toFixed(1)}MB exceeds ${Math.round(limit / 1048576)}MB limit`
          + (images > 0 ? ` (~${images} data-url images; compact the session or reduce history images)` : ' (compact the request)'),
          { status: 413, kind: 'client_error' },
        ));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!settled) resolve(Buffer.concat(chunks)); });
    req.on('error', (e) => { if (!settled) reject(e); settled = true; });
  });
}

export function sendJson(res, status, obj, extraHeaders = null) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    ...(extraHeaders ?? {}),
  });
  res.end(body);
}

export function sendHtml(res, html) {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store', // 页面内联脚本/样式迭代频繁，避免浏览器停在旧版页
    'content-length': Buffer.byteLength(html),
  });
  res.end(html);
}
