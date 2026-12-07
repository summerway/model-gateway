// GLM transport capability driver (MG92).
//
// GLM natively returns usage on the final streaming chunk, so it must NOT
// inject `stream_options: { include_usage: true }` (avoids unknown-field
// risk) — `injectStreamUsage: false` keeps `prepareChatBody` a pure pass
// through. Zero imports from src/ops/, src/monitor/, or src/gateway/ —
// surface comes from the shared pure helper.

import { createOpenAiCompatTransport } from '../shared/openai-compat-transport.js';

const surface = createOpenAiCompatTransport({
  endpoints: ['chat', 'anthropic'],
  auth: 'apiKey',
  injectStreamUsage: false,
});

export const { endpoints, auth, supportsEndpoint, prepareChatBody } = surface;

export default surface;
