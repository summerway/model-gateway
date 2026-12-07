// OpenAI transport capability driver (MG92).
//
// OpenAI-compatible endpoints (`/v1/chat/completions` + Anthropic-native
// `/v1/messages` pass-through). `injectStreamUsage: true`: streaming requests
// get `stream_options: { include_usage: true }` so the final SSE chunk carries
// usage (exact router.js:776-781 injectUsageFlag semantics). Zero imports from
// src/ops/, src/monitor/, or src/gateway/ — surface comes from the shared
// pure helper.

import { createOpenAiCompatTransport } from '../shared/openai-compat-transport.js';

const surface = createOpenAiCompatTransport({
  endpoints: ['chat', 'anthropic'],
  auth: 'apiKey',
  injectStreamUsage: true,
});

export const { endpoints, auth, supportsEndpoint, prepareChatBody } = surface;

export default surface;
