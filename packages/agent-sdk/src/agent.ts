import { AgentLoop, type LoopHost } from '../upstream/agent-loop/core.js';
import { ToolExecutor, success } from '../upstream/tools/internal/core.js';
import { assembleContext, type TurnContext } from './session.js';
import type { ModelAdapter } from './model.js';

export type ToolDefinition = { name: string; description: string; schema: Record<string, unknown> };
export type ToolCall = { name: string; callRef: string; args: Record<string, unknown> };
export function bashTool(targets: readonly string[]): ToolDefinition {
  return {
    name: 'bash',
    description: 'Run a Bash script in an authorized target. Use the reported operation identity to track its effects.',
    schema: { type: 'object', properties: {
      target: { type: 'string', enum: [...targets] },
      script: { type: 'string', minLength: 1 },
    }, required: ['target', 'script'], additionalProperties: false },
  };
}

type Waiting = { kind: 'pending'; workRef: string; reason: string } | { kind: 'unknown'; operationRef: string };
export type ToolResult = Waiting | { kind: 'ok'; value: unknown } | { kind: 'rejected'; code: string };
export type TurnResult =
  | { status: 'done' | 'stopped' }
  | { status: 'waiting'; waitingOn: Waiting }
  | { status: 'failed'; code: 'MODEL_FAILED' | 'BUDGET_EXHAUSTED' | 'HOST_FAILED' };
export type AgentEvent = { kind: 'delta'; text: string } | { kind: 'tool-result'; callRef: string; result: ToolResult };
export type AgentPorts = {
  adapter: ModelAdapter;
  readContext(signal: AbortSignal): Promise<TurnContext>;
  onEvent(event: AgentEvent): Promise<void>;
} & ({ tools?: never; invokeTool?: never } | {
  tools: readonly ToolDefinition[];
  invokeTool(call: ToolCall, signal: AbortSignal): Promise<ToolResult>;
});
export type TurnOptions = {
  turnId: string;
  maxModelRequests: number;
  maxToolCalls: number;
  maxOutputTokens: number;
  signal: AbortSignal;
};

const host: LoopHost = {
  executor: tools => new ToolExecutor(tools),
  async runCode() { throw new Error('Code execution is disabled'); },
};
const toolBudgetExhausted = new Error('Tool call budget exhausted');

function resultSchema(kind: ToolResult['kind'], fields: string[], additionalProperties = false) {
  const strings = Object.fromEntries(fields.map(field => [field, { type: 'string', minLength: 1 }]));
  return { type: 'object', properties: { kind: { type: 'string', enum: [kind] }, ...strings },
    required: ['kind', ...fields], additionalProperties };
}

const toolOutputSchema = { anyOf: [
  resultSchema('ok', [], true),
  resultSchema('rejected', ['code']),
  resultSchema('pending', ['workRef', 'reason']),
  resultSchema('unknown', ['operationRef']),
] };

export async function runTurn(ports: AgentPorts, options: TurnOptions): Promise<TurnResult> {
  if (!Number.isSafeInteger(options.maxToolCalls) || options.maxToolCalls < 0) throw new TypeError('Invalid tool call budget');
  const { signal } = options;
  if (signal.aborted) return { status: 'stopped' };
  const messages = await assembleContext(await ports.readContext(signal));
  const loop = new AgentLoop(host, {}, { runId: options.turnId, parentRunId: null }, signal);
  let waitingOn: Waiting | undefined;
  let remainingTools = options.maxToolCalls;
  const tools = ports.tools?.map(({ name, description, schema }) => ({
    name, description, parameters: schema,
    output: toolOutputSchema, fatalErrors: true,
    async execute(args: Record<string, unknown>, call: { operationId: string; signal: AbortSignal }) {
      if (remainingTools === 0) throw toolBudgetExhausted;
      remainingTools--;
      try {
        const result = await ports.invokeTool!({ name, callRef: call.operationId, args }, call.signal);
        if (result.kind === 'ok' && !Object.hasOwn(result, 'value')) throw new TypeError('A confirmed tool result requires a value');
        return success(result);
      } catch {
        call.signal.throwIfAborted();
        throw new Error('Tool port failed');
      }
    },
  })) ?? [];

  let requestId: string | undefined;
  let rendered = '';
  await loop.run({
    messages, tools, adapter: ports.adapter, codeMode: false, maxParallelToolCalls: 1,
    retry: { attempts: 1, delay: 0 }, maxModelRequests: options.maxModelRequests,
    maxTokens: options.maxOutputTokens, contextWindow: ports.adapter.capabilities?.contextWindow,
    async emit(event: LoopEvent) {
      if (event.type === 'model_progress' || event.type === 'assistant') {
        if (requestId !== event.requestId) { requestId = event.requestId; rendered = ''; }
        const content = event.message.content;
        if (!content.startsWith(rendered)) throw new Error('Model replaced a committed text prefix');
        const delta = content.slice(rendered.length);
        if (delta) await ports.onEvent({ kind: 'delta', text: delta });
        rendered = content;
      }
      if (event.type === 'tool_result' && event.result.ok) {
        const result = event.result.data;
        await ports.onEvent({ kind: 'tool-result', callRef: event.operationId, result });
        if (result.kind === 'pending' || result.kind === 'unknown') {
          waitingOn = result;
          loop.cancel();
        }
      }
    },
  });
  if (signal.aborted) return { status: 'stopped' };
  if (waitingOn) return { status: 'waiting', waitingOn };
  if (loop.state === 'completed') return { status: 'done' };
  const code = (loop.failure as { code?: string } | undefined)?.code;
  if (loop.failure === toolBudgetExhausted || code === 'MODEL_REQUEST_LIMIT' || code === 'INPUT_BUDGET_EXCEEDED') {
    return { status: 'failed', code: 'BUDGET_EXHAUSTED' };
  }
  return { status: 'failed', code: loop.failureSource === 'model' ? 'MODEL_FAILED' : 'HOST_FAILED' };
}

type LoopEvent =
  | { type: 'model_progress' | 'assistant'; requestId: string; message: { content: string } }
  | { type: 'tool_result'; operationId: string; result: { ok: true; data: ToolResult } | { ok: false } }
  | { type: 'other' };
