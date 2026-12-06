import { createHash } from 'node:crypto';
import { ModelError } from './index.js';
import type { ModelAdapter, ModelAdapterOptions, ModelRequest, ModelUsage, ToolCall } from './index.js';
import type { ChatProfile } from './profiles.js';

const overflowMessage = /maximum context length|context length|too many tokens/i;
const catalogTtlMs = 5 * 60_000;
const catalogs = new WeakMap<Function, Map<string, { expiresAt: number; value: any[] }>>();
const catalogReads = new WeakMap<Function, Map<string, Promise<any[]>>>();

// 部分提供方用 400 + 自然语言说明窗口溢出，不给 context_length_exceeded 码。
function isContextOverflow(detail: any) {
  const error = detail?.error;
  return error?.code === 'context_length_exceeded' || (typeof error?.message === 'string' && overflowMessage.test(error.message));
}

export async function readModelCatalog({ apiKey, baseURL, fetcher = fetch, normalize, validation = '' }: any): Promise<any[]> {
  const key = `${validation}\0${baseURL}\0${createHash('sha256').update(String(apiKey ?? '')).digest('hex')}`;
  let cache = catalogs.get(fetcher);
  const cached = cache?.get(key);
  if (cached && cached.expiresAt > Date.now()) return structuredClone(cached.value);
  let reads = catalogReads.get(fetcher);
  let request = reads?.get(key);
  if (!request) {
    request = fetchModelCatalog({ apiKey, baseURL, fetcher }).then(value => normalize ? normalize(value) : value);
    if (!reads) catalogReads.set(fetcher, reads = new Map());
    reads.set(key, request);
  }
  try {
    const value = await request;
    if (!cache) catalogs.set(fetcher, cache = new Map());
    cache.set(key, { expiresAt: Date.now() + catalogTtlMs, value });
    return structuredClone(value);
  } finally {
    if (reads?.get(key) === request) reads.delete(key);
  }
}

async function fetchModelCatalog({ apiKey, baseURL, fetcher }: any): Promise<any[]> {
  let response;
  try {
    response = await fetcher(`${baseURL}/models`, { method: 'GET', headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(5000) });
  } catch (error) {
    throw new ModelError('网络连接失败', { retryable: true, cause: error });
  }
  if (!response.ok) throw new ModelError(`模型清单请求失败 (${response.status})`, { status: response.status, retryable: response.status === 429 || response.status >= 500 });
  let value;
  try { value = await response.json(); }
  catch (error) { throw new ModelError('模型清单响应协议错误', { cause: error }); }
  if (!Array.isArray(value?.data)) throw new ModelError('模型清单响应协议错误');
  return value.data;
}

function contentForProvider(content: any, imageInput: boolean) {
  return Array.isArray(content) ? content.map(part => {
    if (part?.type !== 'image_url') return part;
    const url = part.image_url?.url;
    return imageInput
      ? { type: 'image_url', image_url: { url } }
      : { type: 'text', text: '[图片未读取：当前模型未声明图像输入能力]' };
  }) : content;
}

// 内置 Chat Completions 适配器只有这份请求转换。提供方差异由 profile 声明。
export function createChatCompletions({ apiKey, baseURL, name, fetcher = fetch, profile, capabilities = {}, timeouts = { headers: 60000, idle: 90000 } }: {
  apiKey?: string;
  baseURL: string;
  name: string;
  fetcher?: typeof fetch;
  profile: ChatProfile;
  capabilities?: any;
  timeouts?: { headers: number; idle: number };
}): ModelAdapter {
  const adapter = async ({ messages, tools, signal: parent, requestId, maxTokens, reasoningEffort, toolChoice }: ModelRequest, { onProgress, onTiming }: ModelAdapterOptions = {}) => {
    if (profile.requireApiKey && !apiKey) throw new ModelError(`缺少 ${profile.providerName} API key，请检查 profile 的 config.json`);
    if (profile.thinking !== 'none' && reasoningEffort !== undefined && reasoningEffort !== 'none' && capabilities.reasoningEfforts && !capabilities.reasoningEfforts.includes(reasoningEffort)) throw new ModelError('模型不支持当前思考深度');
    if (toolChoice !== undefined && (typeof toolChoice !== 'string' || !toolChoice || !tools.some(tool => tool.name === toolChoice))) throw new ModelError('指定的模型工具未声明');
    const supportsImage = capabilities.imageInput === true;
    const body = {
      model: name, stream: true, stream_options: { include_usage: true },
      ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
      ...(profile.thinking === 'thinking' && reasoningEffort !== undefined
        ? reasoningEffort === 'none' ? { thinking: { type: 'disabled' } } : { thinking: { type: 'enabled' }, reasoning_effort: reasoningEffort }
        : profile.thinking === 'reasoning_effort' && reasoningEffort !== undefined && reasoningEffort !== 'none' ? { reasoning_effort: reasoningEffort } : {}),
      messages: messages.map(message => {
        if (message.role === 'assistant') return {
          role: 'assistant', content: message.toolCalls?.length ? contentForProvider(message.content, supportsImage) || null : contentForProvider(message.content, supportsImage),
          ...(profile.replayReasoning && message.reasoning !== undefined ? { reasoning_content: message.reasoning } : {}),
          ...(message.toolCalls?.length ? { tool_calls: message.toolCalls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })) } : {})
        };
        if (message.role === 'tool') return { role: 'tool', tool_call_id: message.callId, content: contentForProvider(message.content, supportsImage) };
        return { role: message.role, content: contentForProvider(message.content, supportsImage) };
      }),
      ...(tools.length ? { tools: tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } })) } : {}),
      ...(toolChoice === undefined ? {} : { tool_choice: { type: 'function', function: { name: toolChoice } } })
    };
    const started = performance.now();
    const deadline = new AbortController();
    const signal = parent ? AbortSignal.any([parent, deadline.signal]) : deadline.signal;
    let timeout = setTimeout(() => deadline.abort(new ModelError('等待模型响应头超时', { retryable: true })), timeouts.headers);
    const timing: NonNullable<ModelAdapterOptions['onTiming']> = event => { if (!signal.aborted) onTiming?.(event); };
    let response: Response;
    try {
      try {
        response = await fetcher(`${baseURL}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}), ...(requestId ? { 'X-Request-ID': requestId } : {}) },
          body: JSON.stringify(body),
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        throw new ModelError('网络连接失败', { retryable: true, cause: error });
      }
      clearTimeout(timeout);
      timeout = setTimeout(() => deadline.abort(new ModelError('等待模型输出超时', { retryable: true })), timeouts.idle);
      try { timing({ phase: 'responseHeaders', durationMs: performance.now() - started }); }
      catch (error) { try { await response.body?.cancel(); } finally { throw error; } }
      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        const detail = !retryable && response.headers.get('content-type')?.includes('application/json') ? await response.json() : undefined;
        if (detail === undefined) await response.body?.cancel();
        const value = response.headers.get('retry-after');
        const retryAfter = value !== null && /^\d+$/.test(value) ? Number(value) * 1000 : value === null ? 0 : Math.max(0, Date.parse(value) - Date.now()) || 0;
        const code = isContextOverflow(detail) ? 'context_overflow' : undefined;
        const text = typeof detail?.error?.message === 'string' ? detail.error.message : '';
        const reason = (apiKey ? text.replaceAll(apiKey, '[已隐藏]') : text).slice(0, 1024);
        throw new ModelError(code ? '模型上下文超出窗口限制' : response.status === 429 ? '请求过于频繁' : `模型请求失败 (${response.status})${reason ? `：${reason}` : ''}`, { status: response.status, code, retryable, retryAfter });
      }
      const { content, reasoning, toolCalls, finishReason, hasContent, usage } = await readStream(response, signal, onProgress, started, timing, () => timeout.refresh());
      if (finishReason === 'length') throw new ModelError('模型输出达到长度限制，答复未完成', { code: 'output_truncated' });
      if (finishReason === 'content_filter') throw new ModelError('模型输出被内容过滤，答复未完成');
      if (finishReason === 'insufficient_system_resource' || finishReason === 'aborted') throw new ModelError(`模型生成中断 (${finishReason})`, { retryable: true });
      if (finishReason !== 'stop' && finishReason !== 'tool_calls') throw new ModelError('模型响应协议错误：finish_reason 无效或缺失');
      if (finishReason === 'tool_calls' ? toolCalls.length === 0 : toolCalls.length > 0) throw new ModelError('模型响应协议错误：finish_reason 与 tool_calls 不一致');
      if (finishReason === 'stop' && !hasContent) throw new ModelError('模型响应协议错误：最终答复 content 必须是字符串');
      if (toolCalls.some(call => !call || typeof call.id !== 'string' || !call.id || typeof call.name !== 'string' || !call.name || typeof call.arguments !== 'string')) throw new ModelError('模型响应协议错误：tool_calls 无效');
      return { content, reasoning, toolCalls: toolCalls as ToolCall[], ...(usage === undefined ? {} : { usage }) };
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw error;
    } finally { clearTimeout(timeout); }
  };
  return Object.assign(adapter, { capabilities });
}

async function readStream(response: Response, signal: AbortSignal, onProgress: ModelAdapterOptions['onProgress'], started: number, timing: NonNullable<ModelAdapterOptions['onTiming']>, onOutput: () => void) {
  if (!response.body) throw new ModelError('模型响应流中断', { retryable: true });
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffer = '', content = '', reasoning: string | undefined, finishReason: string | undefined, hasContent = false, done = false;
  let usage: ModelUsage | undefined, firstByte: number | undefined;
  const toolCalls: Array<{ id: string; name: string; arguments?: string }> = [];
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (!done) {
      signal.throwIfAborted();
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try { chunk = await reader.read(); }
      catch (error) {
        if (signal?.aborted || !(error instanceof TypeError)) throw error;
        throw new ModelError('网络连接失败', { retryable: true, cause: error });
      }
      signal.throwIfAborted();
      const received = performance.now();
      if (firstByte === undefined && chunk.value?.byteLength) { firstByte = received; timing({ phase: 'firstByte', durationMs: received - started }); }
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
        if (!data) continue;
        if (data === '[DONE]') { done = true; break; }
        // 非 JSON 帧（保活注释、代理错误页、协议差异）按协议错误处理，与流中断同级可重试，不整轮失败。
        // 原始解析异常作为 cause 保留，调用方仍能读到根本原因。
        let value: any;
        try { value = JSON.parse(data); } catch (error) { throw new ModelError('模型响应协议错误：数据帧不是有效 JSON', { retryable: true, cause: error }); }
        if (value.usage != null) {
          if (!Number.isSafeInteger(value.usage.prompt_tokens) || value.usage.prompt_tokens < 0 || !Number.isSafeInteger(value.usage.completion_tokens) || value.usage.completion_tokens < 0) throw new ModelError('模型响应协议错误：usage 无效');
          const reasoningTokens = value.usage.completion_tokens_details?.reasoning_tokens;
          if (reasoningTokens !== undefined && (!Number.isSafeInteger(reasoningTokens) || reasoningTokens < 0 || reasoningTokens > value.usage.completion_tokens)) throw new ModelError('模型响应协议错误：reasoning_tokens 无效');
          const cachedInputTokens = value.usage.prompt_cache_hit_tokens ?? value.usage.prompt_tokens_details?.cached_tokens;
          if (cachedInputTokens !== undefined && (!Number.isSafeInteger(cachedInputTokens) || cachedInputTokens < 0 || cachedInputTokens > value.usage.prompt_tokens)) throw new ModelError('模型响应协议错误：缓存用量无效');
          usage = { inputTokens: value.usage.prompt_tokens, outputTokens: value.usage.completion_tokens, ...(reasoningTokens === undefined ? {} : { reasoningTokens }), ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }) };
        }
        const choice = value.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta ?? {};
        let advanced = false;
        if (choice.finish_reason != null) {
          if (typeof choice.finish_reason !== 'string' || (finishReason !== undefined && finishReason !== choice.finish_reason)) {
            throw new ModelError('模型响应协议错误：finish_reason 冲突或无效', { retryable: true });
          }
          advanced = finishReason === undefined;
          finishReason = choice.finish_reason;
        }
        let changed = false;
        if (delta.content != null) {
          if (typeof delta.content !== 'string') throw new ModelError('模型响应协议错误：content 无效');
          content += delta.content; hasContent = true; changed = delta.content.length > 0;
        }
        if (delta.reasoning_content != null) {
          if (typeof delta.reasoning_content !== 'string') throw new ModelError('模型响应协议错误：reasoning_content 无效');
          reasoning = (reasoning ?? '') + delta.reasoning_content;
          changed ||= delta.reasoning_content.length > 0;
        }
        if (delta.tool_calls !== undefined) {
          if (!Array.isArray(delta.tool_calls)) throw new ModelError('模型响应协议错误：tool_calls 必须是数组');
          for (const call of delta.tool_calls) {
            if (!Number.isSafeInteger(call?.index) || call.index < 0) throw new ModelError('模型响应协议错误：tool_calls 索引无效');
            const item = toolCalls[call.index] ??= { id: '', name: '' };
            if (call.id !== undefined && typeof call.id !== 'string' || call.function?.name !== undefined && typeof call.function.name !== 'string' || call.function?.arguments !== undefined && typeof call.function.arguments !== 'string') throw new ModelError('模型响应协议错误：tool_calls 无效');
            item.id += call.id ?? ''; item.name += call.function?.name ?? '';
            if (call.function?.arguments !== undefined) item.arguments = (item.arguments ?? '') + call.function.arguments;
            advanced ||= Boolean(call.id || call.function?.name || call.function?.arguments);
          }
        }
        if (advanced || changed) onOutput();
        if (changed && onProgress) { signal?.throwIfAborted(); await onProgress({ content, ...(reasoning === undefined ? {} : { reasoning }) }); }
      }
      if ((done || chunk.done) && firstByte !== undefined) timing({ phase: 'streamEnd', durationMs: received - firstByte });
      if (chunk.done) break;
    }
  } catch (error) {
    try { await reader.cancel(error); } catch { /* 保留原始流失败。 */ }
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
    try { if (done) await reader.cancel(); }
    finally { reader.releaseLock(); }
  }
  if (!done) throw new ModelError('模型响应流中断', { retryable: true });
  return { content, reasoning, toolCalls: Array.from(toolCalls), finishReason, hasContent, usage };
}
