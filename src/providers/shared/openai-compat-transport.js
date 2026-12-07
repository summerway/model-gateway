// OpenAI-compatible transport capability surface factory (MG92).
//
// Shared by the glm/deepseek/openai transport drivers. Pure helper: ZERO
// imports (no src/ops/, src/monitor/, src/gateway/, or even sibling provider
// modules) so any driver importing it stays layer-clean.
//
// Streaming usage semantics (src/gateway/router.js injectUsageFlag): upstream
// providers declared as OpenAI-compatible (`type: 'openai'`) REQUIRE
// `stream_options: { include_usage: true }` when `body.stream === true` so the
// final SSE chunk carries usage; glm natively returns usage on the final chunk
// and must NOT inject (unknown-field risk). Drivers opt in via
// `injectStreamUsage`.

/**
 * Build a frozen transport capability surface.
 *
 * @param {{endpoints?: string[], auth?: 'apiKey'|'oauth',
 *          injectStreamUsage?: boolean}} [options]
 */
export function createOpenAiCompatTransport({
  endpoints = ['chat', 'anthropic'],
  auth = 'apiKey',
  injectStreamUsage = false,
} = {}) {
  const frozenEndpoints = Object.freeze([...endpoints]);
  return Object.freeze({
    endpoints: frozenEndpoints,
    auth,
    supportsEndpoint: (name) => frozenEndpoints.includes(name),
    prepareChatBody: (body) => {
      if (!injectStreamUsage || !body || body.stream !== true) return body;
      return { ...body, stream_options: { ...(body.stream_options ?? {}), include_usage: true } };
    },
  });
}
