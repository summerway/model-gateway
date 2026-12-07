// Claude Code (Anthropic subscription) observed-usage capability driver.
//
// Thin adapter over the shared local parser `src/monitor/claude-local.js`:
// the parsing/state semantics live there, this module only exposes the
// manifest-aligned metadata + delegation surface consumed by the driver
// registry's `loadObservedDriver`.
//
// HARD ISOLATION: imports only Node built-ins and the monitor local parser.
// Zero imports from `src/gateway/`, `src/ops/`, `src/admin/`, or sibling
// provider modules (the lazy loaders own all runtime resolution).

import { posix, win32 } from 'node:path';
import { collectClaude, validateClaudeBatch } from '../../monitor/claude-local.js';

export const id = 'claude-code';
export const clientId = 'claude-code';
export const path = 'claude-code';
export const providerScopeAliases = Object.freeze(['claude', 'claude-code']);

export const allowModel = (model) => typeof model === 'string' && model.startsWith('claude-');

export const defaultPaths = ({ platform, home }) => ({
  projectsDir: (platform === 'win32' ? win32 : posix).join(home, '.claude', 'projects'),
});

export const collect = ({ paths, state, now }) => collectClaude({ projectsDir: paths.projectsDir, state, now });

export const validateBatch = (body, { now, device }) => validateClaudeBatch(body, now, device);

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
