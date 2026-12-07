// DashScope transport capability driver (MG92).
//
// Embeddings-only transport: Alibaba Bailian text vectors behind the
// OpenAI-shaped `/v1/embeddings` endpoint. Request parsing and execution are
// delegated cleanly from `src/gateway/embeddings.js` (no duplicated logic).
// Zero imports from src/ops/ or src/monitor/.

import {
  DASHSCOPE_BATCH,
  parseEmbeddingsRequest,
  embed,
  floatsToBase64,
} from '../../gateway/embeddings.js';

export const endpoints = Object.freeze(['embeddings']);
export const auth = 'apiKey';
export const kind = 'embeddings';

export const supportsEndpoint = (name) => endpoints.includes(name);

/** Pure pass-through: dashscope serves embeddings, not chat bodies. */
export const prepareChatBody = (body) => body;

// Delegated embedding helpers (owned by src/gateway/embeddings.js).
export { DASHSCOPE_BATCH, parseEmbeddingsRequest, embed, floatsToBase64 };

export default {
  endpoints,
  auth,
  kind,
  supportsEndpoint,
  prepareChatBody,
  DASHSCOPE_BATCH,
  parseEmbeddingsRequest,
  embed,
  floatsToBase64,
};
