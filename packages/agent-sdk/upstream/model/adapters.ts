import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { types } from 'node:util';
import type { ModelAdapter } from './index.js';

export type AdapterModel = { id: string; contextWindow?: number; reasoningEfforts?: string[]; defaultReasoningEffort?: string };
export type AdapterFactory = ((config: any) => ModelAdapter | Promise<ModelAdapter>) & {
  listModels?: (config: any) => Promise<AdapterModel[]>;
  providerName?: string;
  requiresApiKey?: boolean;
  isConfigured?: (config: any) => boolean;
};
const require = createRequire(import.meta.url);

// 入口及其依赖须支持同步加载。模块加载不得使用顶层 await、读取凭据或访问网络。
export function discoverAdapters(): Record<string, AdapterFactory> {
  const entries: Array<[string, AdapterFactory]> = [];
  for (const directory of readdirSync(new URL('.', import.meta.url), { withFileTypes: true }).filter(entry => entry.isDirectory()).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    let descriptor: any;
    try { descriptor = require(`./${directory.name}/index.js`).default; }
    catch (error) { throw new Error(`加载模型适配器失败: ${directory.name}`, { cause: error }); }
    if (!descriptor || typeof descriptor !== 'object' || typeof descriptor.id !== 'string' || !descriptor.id.trim() || descriptor.id !== descriptor.id.trim() || typeof descriptor.create !== 'function' || types.isGeneratorFunction(descriptor.create)) throw new Error(`无效模型适配器: ${directory.name}`);
    if (entries.some(([id]) => id === descriptor.id)) throw new Error(`模型适配器 ID 重复: ${descriptor.id} (${directory.name})`);
    if (descriptor.listModels !== undefined && typeof descriptor.listModels !== 'function') throw new Error(`无效模型清单查询: ${directory.name}`);
    if (descriptor.providerName !== undefined && (typeof descriptor.providerName !== 'string' || !descriptor.providerName.trim())) throw new Error(`无效模型提供方名称: ${directory.name}`);
    if (descriptor.requiresApiKey !== undefined && typeof descriptor.requiresApiKey !== 'boolean') throw new Error(`无效 API key 要求: ${directory.name}`);
    if (descriptor.isConfigured !== undefined && typeof descriptor.isConfigured !== 'function') throw new Error(`无效模型配置检查: ${directory.name}`);
    entries.push([descriptor.id, Object.assign(descriptor.create, {
      ...(descriptor.listModels === undefined ? {} : { listModels: descriptor.listModels }),
      ...(descriptor.providerName === undefined ? {} : { providerName: descriptor.providerName }),
      ...(descriptor.requiresApiKey === undefined ? {} : { requiresApiKey: descriptor.requiresApiKey }),
      ...(descriptor.isConfigured === undefined ? {} : { isConfigured: descriptor.isConfigured })
    })]);
  }
  return Object.fromEntries(entries);
}
