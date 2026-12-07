// Antigravity CLI (Gemini subscription) observed-usage capability driver.
//
// Thin adapter over the shared local parser `src/monitor/antigravity-local.js`:
// the parsing/state semantics live there, this module only exposes the
// manifest-aligned metadata + delegation surface consumed by the driver
// registry's `loadObservedDriver`.
//
// The quota hooks below are pure metadata + delegations describing the
// collector-side quota/login/keychain integration (Mac `agy` CLI). Per the
// Gemini quota snapshot invariant they stay display-only and never enter
// routing — that gating lives in the callers, not here.
//
// HARD ISOLATION: imports only Node built-ins and the monitor local parser.
// Zero imports from `src/gateway/`, `src/ops/`, `src/admin/`, or sibling
// provider modules (the lazy loaders own all runtime resolution).

import { posix, win32 } from 'node:path';
import {
  collectAntigravity,
  validateAntigravityBatch,
  validateAntigravityQuota,
  fetchAntigravityQuota,
  findAntigravityLogin,
} from '../../monitor/antigravity-local.js';

export const id = 'antigravity';
export const clientId = 'antigravity-cli';
export const path = 'antigravity';
export const providerScopeAliases = Object.freeze(['gemini', 'antigravity']);

export const allowModel = (model) => typeof model === 'string' && model.startsWith('gemini-');

export const defaultPaths = ({ platform, home }) => ({
  conversationsDir:
    (platform === 'win32' ? win32 : posix).join(home, '.gemini', 'antigravity-cli', 'conversations'),
});

export const collect = ({ paths, state, now }) =>
  collectAntigravity({ conversationsDir: paths.conversationsDir, state, now });

export const validateBatch = (body, { now, device }) => validateAntigravityBatch(body, now, device);

export const supportsQuotaPush = true;

export const quotaHooks = Object.freeze({
  wireProviderId: 'gemini',
  defaultBin: ({ platform, home }) =>
    (platform === 'win32' ? win32 : posix).join(home, '.local', 'bin', platform === 'win32' ? 'agy.exe' : 'agy'),
  logDir: ({ platform, home }) =>
    (platform === 'win32' ? win32 : posix).join(home, '.gemini', 'antigravity-cli', 'log'),
  defaultKeychain: Object.freeze({ service: 'gemini', account: 'antigravity' }),
  validateQuota: (body, now) => validateAntigravityQuota(body, now),
  fetchQuota: (opts) => fetchAntigravityQuota(opts),
  findLogin: (logDir, since, now, opts) => findAntigravityLogin(logDir, since, now, opts),
});

export default {
  id,
  clientId,
  path,
  providerScopeAliases,
  allowModel,
  defaultPaths,
  collect,
  validateBatch,
  supportsQuotaPush,
  quotaHooks,
};
