// Shared models.dev constant for provider driver modules.
//
// Pure zero-import constant module: importing it never evaluates any driver
// capability implementation and never crosses into the gateway/ops/monitor/
// admin layers. pricing/model-guard consumers migrate to this constant so no
// layer depends on src/ops for a plain URL.

export const MODELS_DEV_URL = 'https://models.dev/api.json';
