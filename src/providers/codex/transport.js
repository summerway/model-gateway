// Codex transport capability driver (MG92).
//
// OAuth-authenticated OpenAI Codex subscription transport. `prepareChatBody`
// is a pure pass-through: codex has its own Responses conversion pipeline and
// never injects `stream_options`. `createRuntime` delegates to the existing
// `createCodexProvider` runtime factory. Zero imports from src/ops/ or
// src/monitor/ (gateway delegation is the documented exception for oauth
// runtimes).

import { createCodexProvider } from '../../gateway/providers/codex/index.js';

export const endpoints = Object.freeze(['chat', 'responses', 'images']);
export const auth = 'oauth';

export const supportsEndpoint = (name) => endpoints.includes(name);

/** Pure pass-through: codex owns its chat→responses conversion pipeline. */
export const prepareChatBody = (body) => body;

/**
 * Build a codex provider runtime for a configured gateway provider entry.
 *
 * @param {{secretsDir?: string, provider?: object, fetchImpl?: Function}} [options]
 *   `provider` supplies `models`, optional `baseUrl`, and optional
 *   `originator`; `fetchImpl` overrides the transport fetch (injected in
 *   tests). Unknown fields are never forwarded.
 */
export function createRuntime({ secretsDir, provider, fetchImpl } = {}) {
  return createCodexProvider({
    secretsDir,
    models: provider.models,
    baseUrl: provider.baseUrl ?? undefined,
    ...(provider.originator ? { originator: provider.originator } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

export default { endpoints, auth, supportsEndpoint, prepareChatBody, createRuntime };
