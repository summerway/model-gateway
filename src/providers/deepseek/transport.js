// DeepSeek transport capability driver (MG92).
//
// Legacy deepseek providers ran as `type: 'openai'` OpenAI-compatible
// upstreams: streaming requests REQUIRE `stream_options: { include_usage:
// true }` so the final SSE chunk carries usage (exact router.js:776-781
// injectUsageFlag semantics). Zero imports from src/ops/, src/monitor/, or
// src/gateway/ — surface comes from the shared pure helper.

import { createOpenAiCompatTransport } from '../shared/openai-compat-transport.js';

const surface = createOpenAiCompatTransport({
  endpoints: ['chat', 'anthropic'],
  auth: 'apiKey',
  injectStreamUsage: true,
});

export const { endpoints, auth, supportsEndpoint, prepareChatBody } = surface;

export default surface;
