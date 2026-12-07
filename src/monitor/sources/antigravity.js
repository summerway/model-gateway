// Antigravity CLI source adapter; shared parsing stays in antigravity-local.js.
import { posix, win32 } from 'node:path';
import { collectAntigravity, validateAntigravityBatch } from '../antigravity-local.js';

export default {
  id: 'antigravity',
  path: 'antigravity',
  allowModel: (model) => typeof model === 'string' && model.startsWith('gemini-'),
  defaultPaths: ({ platform, home }) => ({
    conversationsDir: (platform === 'win32' ? win32 : posix).join(home, '.gemini', 'antigravity-cli', 'conversations'),
  }),
  collect: ({ paths, state, now }) => collectAntigravity({ conversationsDir: paths.conversationsDir, state, now }),
  validateBatch: (body, { now, device }) => validateAntigravityBatch(body, now, device),
};
