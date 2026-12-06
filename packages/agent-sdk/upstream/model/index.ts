export class ModelError extends Error {
  override name = 'ModelError';
  retryable: boolean;
  retryAfter: number;
  status?: number;
  declare code?: string;
  constructor(message: string, { retryable = false, retryAfter = 0, status, code, ...options }: { retryable?: boolean, retryAfter?: number, status?: number, code?: string, cause?: unknown } = {}) {
    super(message, options);
    this.retryable = retryable;
    this.retryAfter = retryAfter;
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

export const isModelError = (error: any): error is ModelError => error?.name === 'ModelError';

export type ToolCall = { id: string; name: string; arguments: string };
export type Message = { id?: string; role: string; content: any; reasoning?: string; providerData?: unknown; toolCalls?: ToolCall[]; callId?: string; summary?: boolean };
export type ModelRequest = { requestId?: string; messages: Message[]; tools: any[]; signal?: AbortSignal; maxTokens?: number; reasoningEffort?: string; toolChoice?: string };
export type ModelAdapterOptions = { onProgress?: (snapshot: { content: string; reasoning?: string }) => Promise<void>; onTiming?: (event: { phase: 'responseHeaders' | 'firstByte' | 'streamEnd'; durationMs: number }) => void };
export type ModelUsage = { inputTokens: number; outputTokens: number; reasoningTokens?: number; cachedInputTokens?: number };
export type ModelResult = { content: string; reasoning?: string; providerData?: unknown; toolCalls: ToolCall[]; usage?: ModelUsage };
export type ModelAdapter = ((request: ModelRequest, options?: ModelAdapterOptions) => Promise<ModelResult>) & { capabilities?: { imageInput?: boolean; contextWindow?: number; reasoningEfforts?: string[]; defaultReasoningEffort?: string } };
export type ModelHooks = { before?: Array<(value: ModelRequest) => Promise<ModelRequest | void>>; after?: Array<(value: ModelResult) => Promise<ModelResult | void>> };

export function validateMessages(messages: Message[]) {
  const pending = new Set<string>();
  for (const message of messages) {
    if (!message || !['system', 'user', 'assistant', 'tool'].includes(message.role)) throw new Error('上下文消息类型无效');
    if (message.role === 'tool') {
      if (!message.callId || !pending.delete(message.callId)) throw new Error('工具结果与调用不匹配');
    } else {
      if (pending.size) throw new Error('工具调用缺少结果');
      if (message.role === 'assistant') for (const call of message.toolCalls ?? []) {
        if (!call.id || pending.has(call.id)) throw new Error('工具调用 ID 无效');
        pending.add(call.id);
      }
    }
  }
  if (pending.size) throw new Error('工具调用缺少结果');
}

export async function callModel(adapter: ModelAdapter, request: ModelRequest, hooks: ModelHooks = {}, options?: ModelAdapterOptions) {
  let current = request;
  for (const hook of hooks.before ?? []) { const next = await hook(current); if (next) current = next; }
  if (!Array.isArray(current.messages) || !Array.isArray(current.tools)) throw new Error('模型请求无效');
  validateMessages(current.messages);
  let result = await adapter(current, options);
  for (const hook of hooks.after ?? []) { const next = await hook(result); if (next) result = next; }
  return validateModelResult(result);
}

export function validateModelResult(result: ModelResult): ModelResult {
  if (!result || !Array.isArray(result.toolCalls) || typeof result.content !== 'string') throw new Error('模型响应无效');
  if (result.usage !== undefined) {
    const { inputTokens, outputTokens, reasoningTokens, cachedInputTokens } = result.usage;
    if (!Number.isSafeInteger(inputTokens) || inputTokens < 0 || !Number.isSafeInteger(outputTokens) || outputTokens < 0 || reasoningTokens !== undefined && (!Number.isSafeInteger(reasoningTokens) || reasoningTokens < 0 || reasoningTokens > outputTokens)) throw new Error('模型用量无效');
    if (cachedInputTokens !== undefined && (!Number.isSafeInteger(cachedInputTokens) || cachedInputTokens < 0 || cachedInputTokens > inputTokens)) throw new Error('模型缓存用量无效');
  }
  const ids = new Set<string>();
  for (const call of result.toolCalls) {
    if (!call || typeof call.id !== 'string' || !call.id || ids.has(call.id) || typeof call.name !== 'string' || typeof call.arguments !== 'string') throw new Error('模型返回了无效工具调用');
    ids.add(call.id);
  }
  return result;
}
