export { callModel as generate, ModelError } from '../upstream/model/index.js';
export type { Message, ModelAdapter, ModelAdapterOptions, ModelRequest, ModelResult, ModelUsage } from '../upstream/model/index.js';
export { openaiCompatible, normalizeBaseURL } from '../upstream/model/openai-compatible/index.js';
export { deepseek } from '../upstream/model/deepseek/index.js';
