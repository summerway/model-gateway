// Codex (OpenAI subscription) observed-usage capability driver.
//
// Thin adapter over the shared local parser `src/monitor/codex-local.js`:
// the parsing/state semantics live there, this module only exposes the
// manifest-aligned metadata + delegation surface consumed by the driver
// registry's `loadObservedDriver`.
//
// HARD ISOLATION: imports only Node built-ins and the monitor local parser.
// Zero imports from `src/gateway/`, `src/ops/`, `src/admin/`, or sibling
// provider modules (the lazy loaders own all runtime resolution).

import { posix, win32 } from 'node:path';
import { collectCodex, validateCodexBatch } from '../../monitor/codex-local.js';

export const id = 'codex';
export const clientId = 'codex-cli';
export const path = 'codex-local';
export const providerScopeAliases = Object.freeze(['codex', 'codex-local']);

// Exact parity with src/monitor/sources/codex.js: collectCodex already
// filters to official subscription sessions.
export const allowModel = () => true;

export const defaultPaths = ({ platform, home }) => ({
  projectsDir: (platform === 'win32' ? win32 : posix).join(home, '.codex', 'sessions'),
});

export const collect = ({ paths, state, now }) => collectCodex({ sessionDir: paths.projectsDir, state, now });

export const validateBatch = (body, { now, device }) =>
  validateCodexBatch(body, now, device).map(({ ok, ...row }) => row);

export default {
  id,
  clientId,
  path,
  providerScopeAliases,
  allowModel,
  defaultPaths,
  collect,
  validateBatch,
};
