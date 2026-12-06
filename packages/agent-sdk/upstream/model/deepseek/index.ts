import { ModelError } from '../index.js';
import type { AdapterModel } from '../adapters.js';
import type { ModelAdapter } from '../index.js';
import { createChatCompletions, readModelCatalog } from '../chat-completions.js';
import { deepseekProfile } from '../profiles.js';

const baseURL = 'https://api.deepseek.com';

function effortCapabilities(effort: any): { reasoningEfforts?: string[]; defaultReasoningEffort?: string } {
  if (effort === undefined) return {};
  if (!effort || typeof effort !== 'object' || !Array.isArray(effort.supported_levels) || !effort.supported_levels.length || effort.supported_levels.some((value: unknown) => typeof value !== 'string' || !value) || new Set(effort.supported_levels).size !== effort.supported_levels.length) throw new ModelError('模型能力响应协议错误：effort 无效');
  if (effort.default_level !== undefined && !effort.supported_levels.includes(effort.default_level)) throw new ModelError('模型能力响应协议错误：默认 effort 无效');
  return { reasoningEfforts: [...effort.supported_levels], ...(effort.default_level === undefined ? {} : { defaultReasoningEffort: effort.default_level }) };
}

export async function listModels({ apiKey, fetcher = fetch }: any): Promise<AdapterModel[]> {
  const models = await readModelCatalog({ apiKey, baseURL, fetcher, normalize: validateModels, validation: 'deepseek' });
  return models.map(model => {
    return { id: model.id, ...(model.context_window === undefined ? {} : { contextWindow: model.context_window }), ...effortCapabilities(model.effort) };
  });
}

export async function deepseek({ apiKey, name, fetcher = fetch }: any) {
  const capabilities: NonNullable<ModelAdapter['capabilities']> = {};
  if (apiKey) {
    const models = await readModelCatalog({ apiKey, baseURL, fetcher, normalize: validateModels, validation: 'deepseek' });
    const model = models.find(model => model?.id === name);
    if (model?.input_modalities !== undefined) {
      capabilities.imageInput = model.input_modalities.includes('image');
    }
    Object.assign(capabilities, effortCapabilities(model?.effort));
    if (model?.context_window !== undefined) capabilities.contextWindow = model.context_window;
  }
  return createChatCompletions({ apiKey, baseURL, name, fetcher, profile: deepseekProfile, capabilities });
}

function validateModels(models: any[]) {
  for (const model of models) {
    if (!model || typeof model.id !== 'string' || !model.id) throw new ModelError('模型能力响应协议错误：模型 ID 无效');
    if (model.context_window !== undefined && (!Number.isSafeInteger(model.context_window) || model.context_window < 1)) throw new ModelError('模型能力响应协议错误：context_window 无效');
    if (model.input_modalities !== undefined && (!Array.isArray(model.input_modalities) || !model.input_modalities.every((value: unknown) => typeof value === 'string'))) throw new ModelError('模型能力响应协议错误：input_modalities 无效');
    effortCapabilities(model.effort);
  }
  return models;
}

export default { id: 'deepseek', create: deepseek, listModels, providerName: 'DeepSeek' };
