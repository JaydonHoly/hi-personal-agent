import { ModelError } from '../index.js';
import type { ModelAdapter } from '../index.js';
import { createChatCompletions, readModelCatalog } from '../chat-completions.js';
import { openAICompatibleProfile } from '../profiles.js';

export function normalizeBaseURL(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) throw new TypeError('Base URL 无效');
  const url = new URL(value.trim());
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new TypeError('Base URL 无效');
  return url.toString().replace(/\/+$/, '');
}

const thinkingFormats = ['reasoning_effort', 'thinking'];

// 兼容接口的思考参数格式由连接显式声明。未声明时不发送任何思考参数，保持原行为。
function thinkingProfile(thinkingFormat: any) {
  if (!thinkingFormats.includes(thinkingFormat)) return openAICompatibleProfile;
  return { ...openAICompatibleProfile, thinking: thinkingFormat as 'reasoning_effort' | 'thinking' };
}

function effortDeclaration(reasoningEfforts: any, defaultReasoningEffort: any) {
  if (reasoningEfforts === undefined || reasoningEfforts === null) {
    if (defaultReasoningEffort !== undefined && defaultReasoningEffort !== null) throw new ModelError('默认思考深度不在声明范围内');
    return {};
  }
  if (!Array.isArray(reasoningEfforts) || !reasoningEfforts.length || reasoningEfforts.some(value => typeof value !== 'string' || !value || value !== value.trim()) || new Set(reasoningEfforts).size !== reasoningEfforts.length) throw new ModelError('思考深度声明无效');
  if (defaultReasoningEffort !== undefined && defaultReasoningEffort !== null && !reasoningEfforts.includes(defaultReasoningEffort)) throw new ModelError('默认思考深度不在声明范围内');
  return { reasoningEfforts: [...reasoningEfforts], ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}) };
}

export function openaiCompatible({ apiKey, baseURL, name, fetcher = fetch, imageInput, reasoningEfforts, defaultReasoningEffort, thinkingFormat }: any): ModelAdapter {
  if (typeof baseURL !== 'string' || !baseURL.trim()) throw new ModelError('OpenAI 兼容接口缺少 baseURL');
  if (typeof name !== 'string' || !name.trim()) throw new ModelError('OpenAI 兼容接口缺少模型名称');
  const efforts = effortDeclaration(reasoningEfforts, defaultReasoningEffort);
  if ('reasoningEfforts' in efforts && !thinkingFormats.includes(thinkingFormat)) throw new ModelError('思考深度声明须同时声明思考参数格式');
  return createChatCompletions({ apiKey, baseURL: normalizeBaseURL(baseURL), name, fetcher, profile: thinkingProfile(thinkingFormat), capabilities: { imageInput: imageInput === true, ...efforts } });
}

export async function listModels({ apiKey, baseURL, fetcher }: any) {
  const ids = new Set<string>();
  return (await readModelCatalog({ apiKey, baseURL: normalizeBaseURL(baseURL), fetcher, validation: 'openai-compatible', normalize: models => models.map(model => {
    if (!model || typeof model.id !== 'string' || !model.id.trim() || ids.has(model.id)) throw new ModelError('模型清单响应协议错误：模型 ID 无效或重复');
    ids.add(model.id);
    return model;
  }) })).map(model => ({ id: model.id }));
}

export default {
  id: 'openai-compatible',
  create: openaiCompatible,
  providerName: 'OpenAI 兼容',
  requiresApiKey: false,
  isConfigured: (config: any) => typeof config?.baseURL === 'string' && Boolean(config.baseURL.trim()),
  listModels,
};
