import { callModel, ModelError, isModelError, validateMessages, validateModelResult, type ModelUsage } from '../model/index.js';
import { copyModelData, encodedImageBytes, estimateBytes, measureRequest, requestUsage, planCompaction, summaryRequest, identifyToolImage, imageOmittedText, omitImages, type ImageSource } from '../context/index.js';
import { ArtifactTracker, ToolExecutor, ToolExecutionError, ToolEffectUnknownError, ToolNotStartedError, ToolExecutionUnavailableError, ToolTimeoutError, ToolCleanupError, isEffectUnknown, isNotStarted, isUnavailable, isTimeout, isCleanupFailure, isExecutionFailure, failure, maxCodeCalls, maxCodeSourceBytes, type ArtifactReport } from '../tools/internal/core.js';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { RetryWait } from './retry.js';
import { ToolScheduler } from './tool-scheduler.js';
import { isTerminalState } from './run-state.js';
export { ToolScheduler } from './tool-scheduler.js';
export { isTerminalState, terminalStates } from './run-state.js';

export type RunContext = Readonly<{ runId: string; parentRunId: string | null }>;
export type LoopHooks = Record<string, Array<(value: any, context: RunContext) => any>>;
type ToolResultReference = string | { tool: string; args: Record<string, unknown> };
type ToolResultAsset = (result: { callId: string; tool: string | undefined; bytes: number; content: string }) => ToolResultReference | undefined | Promise<ToolResultReference | undefined>;
export const interruptForPool = Symbol.for('hi-agent.interruptForPool');
type PreparedTool = { prepared: ReturnType<ToolExecutor['prepare']>; rawName: string; deny?: string; exclusive: boolean; endsRun: boolean };
type ApprovalObservation = { outcome: string; source?: string; retryable?: boolean };
type NotStartedObservation = { error: string; userDenied?: true };
type ToolEntry = { call: any; operationId: string; parentOperationId?: string; extension?: any; prepared?: PreparedTool; launched?: boolean; started?: boolean; settled?: boolean; result?: any; outcome?: 'returned' | 'unknown' | 'not_started'; managedTimeout?: boolean; approval?: ApprovalObservation; fileEffect?: string; artifactWindow?: { close(): Promise<ArtifactReport> }; artifactError?: string };
type ModelBudget = { remaining: number };
// 一轮运行的作用域。原先由闭包共享的可变状态集中在这里，私有方法只通过作用域读写状态。
type LoopRunScope = {
  // 调用方配置：运行期间不变
  action: any;
  messages: any[];
  tools: any[];
  adapter: any;
  cwd: string | undefined;
  emit: (event: any, saved?: () => void) => Promise<any>;
  collectTools: (() => any) | undefined;
  beforeModel: ((messages: any[]) => Promise<void>) | undefined;
  handoffBytes: ((messages: any[]) => number | undefined) | undefined;
  materializeImages: ((messages: any[]) => Promise<any[]>) | undefined;
  authorize: any;
  sanitize: (value: any, detail?: any) => any;
  retry: { attempts: number; delay: number };
  maxIdleSteps: number;
  maxModelRequests: number | undefined;
  modelBudget: ModelBudget | undefined;
  toolTimeout: number;
  toolTimeoutLimit: number;
  maxParallelToolCalls: number;
  scheduler: ToolScheduler;
  budgetMessages: (value: any[]) => any[];
  summaryMessages: (value: any[]) => any[];
  usageNoticeTokens: number | undefined;
  onUsageNotice: ((usage: RunUsage & { limit: number }) => void) | undefined;
  trackExecution: any;
  close: (() => Promise<void>) | undefined;
  contextWindow: number | undefined;
  maxTokens: number;
  requestMaxTokens?: number;
  maxToolResultBytes: number;
  maxInputBytes: number | undefined;
  toolResultAsset: ToolResultAsset | undefined;
  policy: { thresholdRatio: number; keepRecentBytes: number; maxTokens: number };
  compact: string | undefined;
  reasoningEffort: string | undefined;
  currentUser: any;
  inputContext: any;
  summaryContext: any;
  signal: AbortSignal;
  budget: number;
  tokenBudget: number | undefined;
  threshold: number;
  artifactTracker: ArtifactTracker | undefined;
  // 运行期可变状态
  unconsumedInputs: any[];
  confirmedNotStarted: Map<string, NotStartedObservation>;
  unfinishedFileApprovals: Set<string>;
  approvalRecovery: boolean;
  emitted: Promise<any>;
  emitFailure: any;
  ended: boolean;
  pending: ToolEntry[];
  assistant: any;
  active: Set<Promise<void>>;
  fatal: { error: any } | undefined;
  idle: number;
  seenCalls: Map<string, string>;
  executor?: ToolExecutor;
  definitions?: any[];
  admissions?: ToolScheduler;
  usageBaseline: any;
  overflow: boolean;
  recovered: boolean;
  completeAfterTools: boolean;
  resourcesClosed: boolean;
  codeMode: boolean;
  codeModeUnavailable?: string;
  codeTool?: any;
  codeRuns: number;
  requestToolNames: Set<string>;
  serialToolBatches: number;
  usage: RunUsage;
  usageNotified: boolean;
};

// 本次运行的模型用量合计。reported 是提供方实际返回用量的请求数；其余请求只计入 requests。
export type RunUsage = { requests: number; reported: number; inputTokens: number; outputTokens: number; totalTokens: number; reasoningTokens?: number; cachedInputTokens?: number };

const defaultMaxToolResultBytes = 40 * 1024;
// 窗口未知时的默认上下文大小，与模型设置页的窗口提示一致。
const defaultContextWindow = 262144;
const bytesPerToken = 3;
const pressureToolResultBytes = 8 * 1024;
const historyImageBatchBytes = 16 * 1024 * 1024;
const toolResultHeadRatio = 0.7;
const toolResultMarkerReserve = 512;

function byteLength(text: string) { return Buffer.byteLength(text, 'utf8'); }
function escapedBytes(text: string) { return byteLength(JSON.stringify(text)) - 2; }
const requestBytes = estimateBytes;
export const approvalRecoveryReminderId = 'agent-loop:approval-recovery';
const approvalRecoveryHint = '审批恢复要求：按工具结果补齐缺少的证据。报告无效且授权已明确时，可以按原参数重审。不要靠反复改写路径或命令尝试。可继续处理已获准的独立操作。';
const approvalCompletionNote = '执行核对：截至这条答复，有文件变更因审批未执行。';

function toolSucceeded(name: string, result: any) {
  return result?.ok === true && (name !== 'bash' || !result.data?.signal && !(Number.isSafeInteger(result.data?.code) && result.data.code !== 0));
}

function preparedFileOperation(request: any, cwd: string | undefined): string | undefined {
  const shell = request.call.name === 'bash' ? request.preparation?.shell : undefined;
  const name = shell?.kind === 'file' ? shell.name : request.call.name;
  const args = shell?.kind === 'file' ? shell.args : request.args;
  const stagedExport = name === 'bash' ? request.preparation?.publish : undefined;
  if (stagedExport) return toolCallIdentity({ name, arguments: JSON.stringify({ command: args.command, kind: stagedExport.kind,
    path: stagedExport.kind === 'directory' ? dirname(stagedExport.target) : stagedExport.target }) });
  if (name !== 'edit' && name !== 'write' && name !== 'remove') return;
  const path = request.preparation?.path ?? args?.path;
  if (typeof path !== 'string') return;
  return toolCallIdentity({ name, arguments: JSON.stringify({ ...args, path: resolve(cwd ?? '.', path) }) });
}
function takeHead(text: string, limit: number) {
  const buffer = Buffer.from(text, 'utf8');
  return buffer.length <= limit ? text : buffer.subarray(0, Math.max(0, limit)).toString('utf8').replace(/\uFFFD+$/, '');
}
function takeTail(text: string, limit: number) {
  const buffer = Buffer.from(text, 'utf8');
  return buffer.length <= limit ? text : buffer.subarray(buffer.length - Math.max(0, limit)).toString('utf8').replace(/^\uFFFD+/, '');
}
function truncateText(text: string, allowance: number, instruction?: string) {
  const bytes = byteLength(text), lines = text.split('\n').length;
  const source = instruction ?? '完整结果未进入模型上下文，此处只保留开头与结尾。';
  const compose = (head: string, tail: string) => `${head}\n\n…[内容已截断：原始 ${bytes} 字节 / ${lines} 行，此处保留开头与结尾，省略约 ${Math.max(0, bytes - byteLength(head) - byteLength(tail))} 字节。${source}需要更多内容时请缩小查询范围（分页、过滤、grep，或读取具体文件的行区间），不要一次取回全部内容。]…\n\n${tail}`;
  let raw = Math.max(0, allowance);
  for (let round = 0; round < 8; round++) {
    const head = takeHead(text, Math.floor(raw * toolResultHeadRatio));
    const tail = takeTail(text, Math.max(0, raw - byteLength(head)));
    const output = compose(head, tail);
    const over = escapedBytes(output) - allowance;
    if (over <= 0) return { text: output, bytes, lines };
    raw = Math.max(0, raw - over - 32);
  }
  return { text: compose('', ''), bytes, lines };
}
function toolCallIdentity(call: any) {
  // 重复计数按工具名和规范化参数判定：键序和空白差异不构成新调用。
  const canonical = (value: any): any => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  let args = call.arguments;
  try { args = JSON.stringify(canonical(JSON.parse(args))); } catch {}
  return createHash('sha256').update(call.name).update('\u0000').update(args).digest('hex');
}

function forgetRecoverableToolFailures(scope: LoopRunScope) {
  for (const [id, observation] of scope.confirmedNotStarted) {
    if (!observation.userDenied) scope.confirmedNotStarted.delete(id);
  }
}
// 无进展比较的是观察结果：同一调用拿到不同结果说明在推进。摘要避免长结果截断后误判。
function toolCallObservation(entry: any) {
  if (!entry.started) return 'not_started';
  try {
    const result = entry.result;
    if (result?.image === true && typeof result.data?.data === 'string') {
      const { data, ...metadata } = result.data;
      return createHash('sha256').update(JSON.stringify({ ...result, data: metadata })).update('\u0000').update(data).digest('hex');
    }
    return createHash('sha256').update(JSON.stringify(result ?? null)).digest('hex');
  }
  catch { return String(entry.result); }
}
function collectStringLeaves(value: any, leaves: Array<{ parent: any; key: any }> = [], depth = 0) {
  if (!value || typeof value !== 'object' || depth > 8 || leaves.length > 4000) return leaves;
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (typeof item === 'string') leaves.push({ parent: value, key });
    else if (item && typeof item === 'object') collectStringLeaves(item, leaves, depth + 1);
  }
  return leaves;
}
function truncateToolPayload(payload: any, limit: number, reference?: ToolResultReference, instruction?: string) {
  const originalBytes = payload.originalBytes ?? byteLength(JSON.stringify(payload));
  let lines = payload.originalLines ?? 0;
  if (typeof reference === 'string') payload.fullResultPath = reference;
  else if (reference !== undefined) payload.fullResult = reference;
  payload.truncated = true;
  payload.originalBytes = originalBytes;
  payload.originalLines = lines;
  for (let round = 0; round < 32; round++) {
    const current = byteLength(JSON.stringify(payload));
    if (current <= limit) break;
    const leaves = (typeof payload.error === 'string' ? [{ parent: payload, key: 'error' }] : collectStringLeaves(payload.data))
      .sort((left, right) => escapedBytes(right.parent[right.key]) - escapedBytes(left.parent[left.key]));
    if (!leaves.length) break;
    const leaf = leaves[0], text: string = leaf.parent[leaf.key], size = escapedBytes(text);
    const allowance = Math.max(1024, size - (current - limit) - toolResultMarkerReserve);
    if (allowance >= size) break;
    const truncated = truncateText(text, Math.min(allowance, size - 1), instruction);
    leaf.parent[leaf.key] = truncated.text;
    lines = Math.max(lines, truncated.lines);
  }
  payload.originalLines = lines;
  let content = JSON.stringify(payload);
  if (byteLength(content) > limit) {
    if (typeof payload.error === 'string') payload.error = '工具错误正文超出模型上下文预算。';
    else payload.data = { omitted: true };
    content = JSON.stringify(payload);
  }
  return content;
}

function parseToolPayload(text: string) {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && (Object.hasOwn(value, 'ok') || Object.hasOwn(value, 'outcome'))) return value;
  } catch {}
}

export type LoopHost = {
  defaultMaxTokens?: number;
  toolBatchReminder?(consecutive: number): { role: 'system'; id: string; content: string } | undefined;
  executor(tools: any[]): ToolExecutor;
  runCode(source: string, options: { cwd: string; signal: AbortSignal; timeoutMs: number; startupTimeoutMs: number; start: (identity: any) => Promise<void>; track?: (identity: any) => Promise<any>; dispatch: (name: string, args: object, index: number) => Promise<any> }): Promise<any>;
  artifacts?(cwd: string): ArtifactTracker;
  resultObservations?(data: any): ArtifactReport['observe'] | undefined;
  toolResultPathHint?(path: string): string;
};

export class AgentLoop {
  #state = 'idle';
  #controller = new AbortController();
  #signal: AbortSignal;
  #scheduler: ToolScheduler | undefined;
  #failure: any;
  #modelFailure: any;
  #stopReason: string | undefined;
  #retryWait = new RetryWait();
  #modelBudget: ModelBudget | undefined;
  #modelBudgetLimit: number | undefined;
  #warnedImageInput = false;
  #inputs: Array<{ apply: (saved: (result: any) => void) => Promise<any>; resolve: () => void; reject: (error: any) => void }> = [];
  #acceptInputs = false;
  enqueue(apply: (saved: (result: any) => void) => Promise<any>, onQueued?: () => void) {
    if (!this.#acceptInputs || this.signal.aborted) return Promise.reject(Object.assign(new Error('运行已结束或正在停止'), { code: 'RUN_NOT_ACTIVE' }));
    return new Promise<void>((resolve, reject) => {
      const input = { apply, resolve, reject };
      this.#inputs.push(input);
      try { onQueued?.(); }
      catch (error) { this.#inputs.splice(this.#inputs.indexOf(input), 1); throw error; }
    });
  }
  get state() { return this.#state; }
  get failure() { return this.#failure; }
  get failureSource() { return this.#failure === undefined ? undefined : this.#failure === this.#modelFailure ? 'model' : 'host'; }
  get signal() { return this.#signal; }
  get modelBudget() { return this.#modelBudget; }
  get scheduler() { return this.#scheduler; }
  hooks: LoopHooks;
  context: RunContext;
  constructor(private readonly host: LoopHost, hooks: LoopHooks = {}, context: RunContext = { runId: randomUUID(), parentRunId: null }, parentSignal?: AbortSignal) { this.hooks = hooks; this.context = Object.freeze({ ...context }); this.#signal = parentSignal ? AbortSignal.any([this.#controller.signal, parentSignal]) : this.#controller.signal; }
  cancel() { this.#controller.abort(new DOMException('运行已停止', 'AbortError')); }
  [interruptForPool]() { this.#controller.abort(new DOMException('协作已结束', 'AbortError')); }
  stop(reason: string) { this.#stopReason = reason; }
  #applyStop() { if (this.#stopReason) this.#controller.abort(new DOMException(this.#stopReason, 'AbortError')); }
  wait() { if (this.state !== 'waiting') throw new Error('当前状态不能等待'); this.#retryWait.pause(); }
  retry() { if (this.state !== 'waiting') throw new Error('当前状态不能重试'); this.#retryWait.resume(); }
  async hook(name: string, value: any) {
    const errors = [];
    for (const hook of this.hooks[name] ?? []) {
      if (name !== 'end') this.signal.throwIfAborted();
      try { value = await hook(value, this.context) ?? value; }
      catch (error) { if (name !== 'end') throw error; if (!this.signal.aborted || error !== this.signal.reason) errors.push(error); }
    }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, '结束 hook 失败');
    return value;
  }
  async run(options: any) { return await this.#run(options); }
  async runAction(options: any) { return await this.#run({ ...options, messages: [], adapter: {}, action: options.call }); }
  async #run(options: any) {
    if (this.state !== 'idle') throw new Error('运行已经开始');
    const scope = this.#createScope(options);
    this.#acceptInputs = scope.compact === undefined;
    try {
      this.#validateLimits(scope);
      this.#initialize(scope);
      if (scope.action) { await this.#runAction(scope); return; }
      await this.#runTurns(scope);
    } catch (error) { await this.#fail(scope, error); }
    finally { await this.#release(scope); }
  }

  #createScope({ action, messages, tools, adapter, cwd, emit, collectTools, beforeModel, handoffBytes, materializeImages, authorize, sanitize = (value: any) => value, retry = { attempts: 3, delay: 1000 }, maxIdleSteps = 12, maxModelRequests, modelBudget, toolTimeout = 120000, toolTimeoutLimit = 1800000, maxParallelToolCalls = 10, scheduler, budgetMessages = (value: any[]) => value, summaryMessages = (value: any[]) => value, trackExecution, usageNoticeTokens, onUsageNotice, close, contextWindow, maxTokens: requestMaxTokens = this.host.defaultMaxTokens, maxToolResultBytes = defaultMaxToolResultBytes, maxInputBytes, toolResultAsset, compaction = {}, compact, reasoningEffort, inputContext, currentUser = [...messages].reverse().find(message => message.role === 'user' && !message.summary), summaryContext, codeMode, codeModeUnavailable }: any): LoopRunScope {
    const policy = { thresholdRatio: 0.8, keepRecentBytes: 64 * 1024, maxTokens: 16384, ...compaction };
    const maxTokens = requestMaxTokens ?? defaultContextWindow / 4;
    const tokenBudget = contextWindow === undefined ? undefined : contextWindow - maxTokens;
    // 字节额度跟随窗口：已知窗口取输入余量的等价字节数，未知窗口按默认上下文大小折算。
    const budget = maxInputBytes ?? ((tokenBudget ?? defaultContextWindow - maxTokens) * bytesPerToken);
    const currentIndex = messages.findIndex(message => message === currentUser || (currentUser?.id !== undefined && message.id === currentUser.id));
    return {
      action, messages, tools, adapter, cwd, emit, collectTools, beforeModel, handoffBytes, materializeImages, authorize, sanitize, retry, maxIdleSteps,
      maxModelRequests, modelBudget, toolTimeout, toolTimeoutLimit, maxParallelToolCalls, scheduler, budgetMessages, summaryMessages, trackExecution,
      usageNoticeTokens, onUsageNotice,
      close, contextWindow, maxTokens, requestMaxTokens, maxToolResultBytes, maxInputBytes, toolResultAsset, policy, compact, reasoningEffort,
      currentUser, inputContext, summaryContext,
      signal: this.signal,
      budget,
      tokenBudget,
      threshold: contextWindow === undefined ? budget * policy.thresholdRatio : Math.min(contextWindow * policy.thresholdRatio, tokenBudget!),
      artifactTracker: typeof cwd === 'string' && cwd ? this.host.artifacts?.(cwd) : undefined,
      unconsumedInputs: compact === undefined && currentUser && (currentIndex < 0 || !messages.slice(currentIndex + 1).some(message => message.role === 'assistant')) ? [currentUser] : [],
      confirmedNotStarted: new Map<string, NotStartedObservation>(),
      unfinishedFileApprovals: new Set(),
      approvalRecovery: false,
      emitted: Promise.resolve(),
      emitFailure: undefined,
      ended: false,
      pending: [],
      assistant: undefined,
      active: new Set<Promise<void>>(),
      fatal: undefined,
      idle: 0,
      // 无进展判定按同一调用观察到的结果是否变化：参数不变但结果在推进仍算进展。
      seenCalls: new Map<string, string>(),
      usageBaseline: undefined,
      overflow: false,
      recovered: false,
      completeAfterTools: false,
      resourcesClosed: false,
      codeMode: codeMode === true && !action,
      codeModeUnavailable,
      codeRuns: 0,
      requestToolNames: new Set(),
      serialToolBatches: 0,
      usage: { requests: 0, reported: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      usageNotified: false
    };
  }

  #validateLimits(scope: LoopRunScope) {
    if ((scope.maxModelRequests !== undefined && (!Number.isSafeInteger(scope.maxModelRequests) || scope.maxModelRequests < 1)) || !Number.isSafeInteger(scope.maxIdleSteps) || scope.maxIdleSteps < 0 || !Number.isSafeInteger(scope.maxParallelToolCalls) || scope.maxParallelToolCalls < 1 || !Number.isSafeInteger(scope.toolTimeout) || scope.toolTimeout < 1 || scope.toolTimeout > 2147483647 || !Number.isSafeInteger(scope.toolTimeoutLimit) || scope.toolTimeoutLimit < 1 || scope.toolTimeoutLimit > 2147483647 || !Number.isSafeInteger(scope.retry.attempts) || scope.retry.attempts < 1 || !Number.isFinite(scope.retry.delay) || scope.retry.delay < 0 || (scope.usageNoticeTokens !== undefined && (!Number.isSafeInteger(scope.usageNoticeTokens) || scope.usageNoticeTokens < 1)) || (scope.onUsageNotice !== undefined && typeof scope.onUsageNotice !== 'function')) throw new TypeError('运行预算或重试配置无效');
    if (!Number.isSafeInteger(scope.maxTokens) || scope.maxTokens < 1 || (scope.contextWindow !== undefined && (!Number.isSafeInteger(scope.contextWindow) || scope.contextWindow < 1 || scope.threshold <= 0)) || !Number.isFinite(scope.policy.thresholdRatio) || !(scope.policy.thresholdRatio > 0 && scope.policy.thresholdRatio < 1) || !Number.isSafeInteger(scope.policy.keepRecentBytes) || scope.policy.keepRecentBytes < 0 || !Number.isSafeInteger(scope.policy.maxTokens) || scope.policy.maxTokens < 1 || (scope.compact !== undefined && typeof scope.compact !== 'string')) throw new TypeError('上下文压缩预算无效');
    if (!Number.isSafeInteger(scope.maxToolResultBytes) || scope.maxToolResultBytes < 1024 || (scope.maxInputBytes !== undefined && (!Number.isSafeInteger(scope.maxInputBytes) || scope.maxInputBytes < 4096)) || !Number.isSafeInteger(scope.budget) || scope.budget < 1 || (scope.toolResultAsset !== undefined && typeof scope.toolResultAsset !== 'function')) throw new TypeError('上下文绝对预算上限无效');
  }

  #initialize(scope: LoopRunScope) {
    for (const [index, message] of scope.messages.entries()) scope.messages[index] = identifyToolImage(message, `legacy:${index}`);
    this.#modelBudget = scope.modelBudget ?? (scope.maxModelRequests === undefined ? undefined : { remaining: scope.maxModelRequests });
    // 只把本层生效的上限写进失败消息；子运行沿用根的预算对象，不重复记录。
    this.#modelBudgetLimit = scope.modelBudget === undefined ? scope.maxModelRequests : undefined;
    scope.scheduler ??= new ToolScheduler(scope.maxParallelToolCalls);
    this.#scheduler = scope.scheduler;
    scope.admissions = new ToolScheduler(scope.maxParallelToolCalls);
    if (scope.codeMode && !scope.tools.some(tool => tool.name === 'code_mode')) scope.codeTool = this.#codeModeTool(scope);
    scope.executor = this.host.executor(scope.codeTool ? [...scope.tools, scope.codeTool] : scope.tools);
    scope.definitions = scope.executor!.definitions();
  }

  async #runAction(scope: LoopRunScope) {
      scope.assistant = { toolCalls: [structuredClone(scope.action)] };
      scope.pending = [{ call: structuredClone(scope.action), operationId: scope.action.id }];
      await this.#transition(scope, 'settling'); await this.#transition(scope, 'tools');
      await this.#admit(scope, scope.pending[0]); await this.#drainTools(scope);
      await this.#closeResources(scope); await this.#transition(scope, 'settling');
      scope.ended = true; await this.hook('end', { state: 'completed' }); await this.#transition(scope, 'completed'); return;
  }

  async #nextRequest(scope: LoopRunScope) {
    let input: any, handledPressure = false;
    for (;;) {
      if (await this.#takeInputs(scope)) handledPressure = false;
      if (scope.beforeModel) await observe(() => scope.beforeModel(scope.messages), scope.signal);
      scope.signal.throwIfAborted();
      if (scope.compact !== undefined) {
        await this.#compactContext(scope, 'manual');
        if (this.state === 'idle') await this.#transition(scope, 'settling');
        await this.#closeResources(scope); scope.ended = true; await this.hook('end', { state: 'completed' }); scope.signal.throwIfAborted(); await this.#transition(scope, 'completed'); return undefined;
      }
      const mediaPressure = !handledPressure && this.#historyImageBytes(scope) > historyImageBatchBytes;
      if (mediaPressure && scope.materializeImages) await this.#compactContext(scope, 'media');
      const messages = scope.materializeImages ? await scope.materializeImages(scope.messages) : scope.messages;
      const prepared = await observe(() => this.hook('modelBefore', { messages: copyModelData(messages), tools: structuredClone(scope.definitions!), signal: scope.signal }), scope.signal);
      const modelMessages = prepared.messages.map(message => {
        if (message.origin === undefined) return message;
        const { origin, ...modelMessage } = message;
        return modelMessage;
      });
      const reminder = this.host.toolBatchReminder?.(scope.serialToolBatches);
      if (reminder) modelMessages.push(reminder);
      if (scope.approvalRecovery) modelMessages.push({ role: 'system', id: approvalRecoveryReminderId, content: approvalRecoveryHint });
      input = { messages: modelMessages, tools: this.#modelTools(prepared.tools), ...(scope.requestMaxTokens === undefined ? {} : { maxTokens: scope.requestMaxTokens }), ...(scope.reasoningEffort === undefined ? {} : { reasoningEffort: scope.reasoningEffort }) };
      const batchPending = mediaPressure && !scope.materializeImages;
      if (!handledPressure && (scope.overflow || batchPending || this.#underPressure(scope, input))) {
        handledPressure = true;
        if (this.#fixedBytes(input) > scope.budget) throw this.#budgetFailure(scope, input);
        if (scope.overflow || this.#underPressure(scope, input)) await this.#pruneContext(scope, input);
        if (scope.overflow || batchPending || this.#underPressure(scope, input)) {
          const reason = scope.overflow ? 'overflow' : batchPending ? 'media' : requestBytes(input) > scope.budget ? 'budget' : 'threshold';
          const requestTools = input.tools;
          input = undefined;
          await this.#compactContext(scope, reason, requestTools);
        }
        scope.overflow = false;
        continue;
      }
      if (!await this.#takeInputs(scope)) break;
      handledPressure = false;
    }

    return input;
  }

  async #runTurns(scope: LoopRunScope) {
    while (true) {
      this.#applyStop();
      scope.signal.throwIfAborted();
      const input = await this.#nextRequest(scope);
      if (input === undefined) return;
      const handoffBytes = scope.handoffBytes?.(input.messages);
      if (handoffBytes !== undefined) {
        const continuationBytes = Math.min(scope.budget, (scope.tokenBudget ?? Infinity) * bytesPerToken) - this.#fixedBytes(input);
        if (handoffBytes < continuationBytes) throw Object.assign(new Error('会话处理后仍占用过多内存'), { code: 'SESSION_MEMORY_PRESSURE', continuationBytes });
      }
      await this.#transition(scope, 'model');
      const bytes = requestBytes(input);
      if (bytes > scope.budget || scope.tokenBudget !== undefined && this.#measure(scope, input).tokens > scope.tokenBudget) throw this.#budgetFailure(scope, input);
      let result, requestId;
      try { ({ result, requestId } = await this.#requestModelFor(scope, input)); }
      catch (error) {
        // 上下文溢出只恢复一次：恢复后先压缩再请求，不重复恢复；再次被拒时报出可操作分项。
        if (isModelError(error) && error.code === 'context_overflow') {
          if (scope.recovered) throw this.#budgetFailure(scope, input);
          this.#modelFailure = undefined; scope.recovered = true; scope.overflow = true; continue;
        }
        throw error;
      }
      scope.unconsumedInputs = [];
      const nextUsage = requestUsage(input, result);
      if (this.hooks.modelAfter?.length) result = validateModelResult(await observe(() => this.hook('modelAfter', structuredClone(result)), scope.signal));
      scope.signal.throwIfAborted();
      const content = !result.toolCalls.length && scope.unfinishedFileApprovals.size
        ? [result.content, approvalCompletionNote].filter(Boolean).join('\n\n') : result.content;
      scope.assistant = { role: 'assistant', content, reasoning: result.reasoning, providerData: result.providerData, toolCalls: result.toolCalls };
      await this.#emitEvent(scope, 'assistant', { requestId, message: scope.assistant, usage: result.usage }, () => {
        if (nextUsage) scope.usageBaseline = nextUsage;
        if (scope.codeTool) scope.requestToolNames = new Set(input.tools.map((tool: any) => tool.name));
        scope.pending = result.toolCalls.map(call => ({ call: structuredClone(call), operationId: `${requestId}:${call.id}` }));
      });
      scope.messages.push(scope.assistant);
      scope.signal.throwIfAborted();
      if (!scope.pending.length) {
        this.#applyStop(); scope.signal.throwIfAborted();
        if (await this.#takeInputs(scope) || this.#inputs.length) continue;
        this.#acceptInputs = false;
        await this.#closeResources(scope); scope.ended = true; await this.hook('end', { state: 'completed' }); scope.signal.throwIfAborted(); await this.#transition(scope, 'completed'); return;
      }
      if (await this.#runToolBatch(scope) === 'completed') return;
    }
  }

  async #runToolBatch(scope: LoopRunScope) {
    await this.#transition(scope, 'tools');
    const batch = [...scope.pending];
    scope.approvalRecovery = false;
    for (const entry of batch) {
      scope.signal.throwIfAborted();
      if (entry.launched) continue;
      await this.#admit(scope, entry);
      if (scope.completeAfterTools) break;
    }
    await this.#drainTools(scope);
    scope.serialToolBatches = batch.length === 1 ? scope.serialToolBatches + 1 : 0;
    if (batch.some(entry => entry.started && toolSucceeded(entry.call.name, entry.result))) forgetRecoverableToolFailures(scope);
    else for (const entry of batch) {
      if (!entry.started && !entry.approval?.retryable && entry.outcome !== 'unknown' && entry.result?.ok === false) {
        const id = toolCallIdentity(entry.call);
        if (!scope.confirmedNotStarted.get(id)?.userDenied) scope.confirmedNotStarted.set(id, { error: entry.result.error });
      }
    }
    if (scope.maxIdleSteps) {
      const observations = batch.map(toolCallObservation);
      const identities = batch.map(entry => toolCallIdentity(entry.call));
      const repeated = batch.every((entry, index) => scope.seenCalls.get(identities[index]) === observations[index]);
      scope.idle = batch.every(entry => !entry.started) || repeated ? scope.idle + 1 : 0;
      batch.forEach((entry, index) => scope.seenCalls.set(identities[index], observations[index]));
      if (scope.idle >= scope.maxIdleSteps) throw new Error('本轮连续无进展，已停止');
    }
    if (scope.completeAfterTools) {
      while (scope.pending.length) await this.#saveTool(scope, scope.pending[0], failure('前序工具已结束本轮运行，工具未执行'), 'not_started');
      this.#acceptInputs = false;
      if (await this.#takeInputs(scope)) {
        this.#acceptInputs = true;
        scope.completeAfterTools = false;
        this.#updateTools(scope);
        await this.#transition(scope, 'settling');
        return 'continue';
      }
      await this.#transition(scope, 'settling');
      await this.#closeResources(scope);
      scope.ended = true; await this.hook('end', { state: 'completed' }); scope.signal.throwIfAborted(); await this.#transition(scope, 'completed'); return 'completed';
    }
    this.#updateTools(scope);
    await this.#transition(scope, 'settling');

    return 'continue';
  }

  #updateTools(scope: LoopRunScope) {
    if (!scope.collectTools) return;
    const additions = scope.collectTools();
    if (Array.isArray(additions) && !additions.length) return;
    if (Array.isArray(additions)) scope.executor!.register(additions);
    else scope.executor!.replace(scope.codeTool ? [...additions.tools, scope.codeTool] : additions.tools);
    scope.definitions = scope.executor!.definitions();
    forgetRecoverableToolFailures(scope);
  }

  async #closeResources(scope: LoopRunScope) { if (!scope.resourcesClosed) { scope.resourcesClosed = true; await scope.close?.(); } }

  async #takeInputs(scope: LoopRunScope) {
    let added = false;
    while (this.#inputs.length) {
      scope.signal.throwIfAborted();
      const input = this.#inputs.shift()!;
      let confirmed = false;
      const saved = (result: any) => {
        if (confirmed) return;
        confirmed = true;
        if (result.context) {
          const index = scope.inputContext ? scope.messages.indexOf(scope.inputContext) : -1;
          if (index < 0) scope.messages.push(result.context);
          else scope.messages.splice(index, 1, result.context);
          scope.inputContext = result.context;
        }
        scope.messages.push(result.message); scope.currentUser = result.message;
        scope.unconsumedInputs.push(result.message);
        const directUser = (result.message.origin ?? 'user') === 'user';
        if (directUser || result.authorizationChanged === true) scope.confirmedNotStarted.clear();
        else forgetRecoverableToolFailures(scope);
        if (directUser) {
          scope.unfinishedFileApprovals.clear();
          scope.approvalRecovery = false;
        }
        scope.serialToolBatches = 0; added = true; input.resolve();
      };
      try {
        const result = await input.apply(saved);
        if ('error' in result) input.reject(result.error);
        else saved(result);
      } catch (error) { input.reject(error); throw error; }
    }
    return added;
  }

  // 事件持久化失败后停止后续非收尾事件，并保留首个失败。运行仍按原失败原因收尾。
  #emitEvent(scope: LoopRunScope, type: string, data: any, saved?: () => void) {
    const mandatory = type === 'state' || type === 'error' || type === 'tool_result' || type === 'code_tool_result';
    if (scope.emitFailure && !mandatory) return Promise.resolve();
    const task = scope.emitted.then(async () => {
      if (type === 'model_progress' && scope.signal.aborted) return;
      await scope.emit({ type, ...data }, saved); saved?.();
    });
    scope.emitted = task.catch(error => { scope.emitFailure ??= error; });
    return task;
  }

  #modelTools(value: any[]) { return value.map(({ name, description, parameters }) => ({ name, description, parameters })); }

  #measure(scope: LoopRunScope, request: any) { return measureRequest(request, scope.usageBaseline); }

  #historyImageBytes(scope: LoopRunScope) {
    const protectedIds = new Set([scope.currentUser, ...scope.unconsumedInputs].filter(Boolean).map(message => message.id ?? message));
    return encodedImageBytes(scope.messages.filter(message => !protectedIds.has(message.id ?? message)));
  }

  #underPressure(scope: LoopRunScope, request: any) {
    const size = this.#measure(scope, request);
    return size.bytes > scope.budget || (scope.contextWindow === undefined ? size.bytes : size.tokens) >= scope.threshold;
  }

  async #transition(scope: LoopRunScope, next: string) {
    const previous = this.state;
    const transitions: Record<string, string[]> = {
      idle: ['model', 'compacting', 'settling', 'failed', 'cancelled'], model: ['settling', 'failed', 'cancelled'],
      tools: ['settling', 'failed', 'cancelled'], waiting: ['model', 'compacting', 'settling', 'failed', 'cancelled'],
      compacting: ['settling', 'failed', 'cancelled'],
      settling: ['model', 'tools', 'compacting', 'waiting', 'completed', 'failed', 'cancelled']
    };
    if (!transitions[previous]?.includes(next)) throw new Error(`非法状态转换: ${previous} → ${next}`);
    const terminal = isTerminalState(next);
    if (!terminal) this.#state = next;
    try { if (!scope.signal.aborted) await observe(() => this.hook('state', { previous, next }), scope.signal); }
    catch (error) { if (!scope.signal.aborted || error !== scope.signal.reason) throw error; }
    if (next === 'completed') scope.signal.throwIfAborted();
    // 终态记录带本次运行的用量合计，调用方据此换算每次运行的花费。
    await this.#emitEvent(scope, 'state', terminal && scope.usage.requests ? { state: next, usage: { ...scope.usage } } : { state: next });
    if (terminal) this.#state = next;
  }

  async #requestModelFor(scope: LoopRunScope, input: any, purpose = 'response', imageSources?: ImageSource[]) {
    if (!this.#warnedImageInput && scope.adapter.capabilities?.imageInput === false && input.messages.some(message => Array.isArray(message.content) && message.content.some(part => part?.type === 'image_url'))) {
      this.#warnedImageInput = true;
      await this.#emitEvent(scope, 'image_input_unavailable', {});
    }
    const outcome = await this.#requestModel({ adapter: scope.adapter, retry: scope.retry, signal: scope.signal, messages: scope.messages, currentUser: scope.currentUser, codeModeUnavailable: scope.codeModeUnavailable, event: (type: string, data: any, saved?: () => void) => this.#emitEvent(scope, type, data, saved), state: (next: string) => this.#transition(scope, next) }, input, purpose, imageSources);
    this.#recordUsage(scope, outcome.result.usage);
    return outcome;
  }

  // 用量按每次成功返回累加。提供方未返回用量时只增加请求数，不推测 token。
  #recordUsage(scope: LoopRunScope, usage: ModelUsage | undefined) {
    const totals = scope.usage;
    totals.requests++;
    if (usage) {
      totals.reported++;
      totals.inputTokens += usage.inputTokens;
      totals.outputTokens += usage.outputTokens;
      if (usage.reasoningTokens !== undefined) totals.reasoningTokens = (totals.reasoningTokens ?? 0) + usage.reasoningTokens;
      if (usage.cachedInputTokens !== undefined) totals.cachedInputTokens = (totals.cachedInputTokens ?? 0) + usage.cachedInputTokens;
    }
    totals.totalTokens = totals.inputTokens + totals.outputTokens;
    // 阈值只决定提示时机，不中止运行：长跑继续，是否告警由宿主决定。
    if (!scope.usageNotified && scope.usageNoticeTokens !== undefined && totals.totalTokens >= scope.usageNoticeTokens) {
      scope.usageNotified = true;
      // 提示不改变运行结果：宿主回调异常在此隔离，与必需事件（state、error、tool_result）的失败处理不同。
      try { scope.onUsageNotice?.({ ...totals, limit: scope.usageNoticeTokens }); }
      catch { /* 静默：运行继续，用量已记入终态记录 */ }
    }
  }

  async #compactContext(scope: LoopRunScope, reason: string, requestTools = this.#modelTools(scope.definitions ?? [])) {
    const inputLimit = Math.min(scope.budget, scope.tokenBudget === undefined ? Infinity : scope.tokenBudget * bytesPerToken);
    const contextRequest = (items: any[]) => ({ messages: scope.budgetMessages(items), tools: requestTools, maxTokens: scope.maxTokens, ...(scope.reasoningEffort === undefined ? {} : { reasoningEffort: scope.reasoningEffort }) });
    const contextBytes = (items: any[]) => requestBytes(contextRequest(items));
    const summary = { role: 'user', content: '<compacted-context>\n\n</compacted-context>', summary: true };
    let keepRecentBytes = reason === 'overflow' || reason === 'media' ? 0 : scope.policy.keepRecentBytes;
    // 一次摘要把整段历史放不进输入额度时，逐轮把最老的一段换成新摘要，直到请求回到额度内。
    for (;;) {
      let plan = planCompaction(scope.messages, keepRecentBytes, scope.currentUser, scope.unconsumedInputs[0]);
      if (!plan && keepRecentBytes > 0 && contextBytes(scope.messages) > inputLimit) {
        keepRecentBytes = 0;
        plan = planCompaction(scope.messages, keepRecentBytes, scope.currentUser, scope.unconsumedInputs[0]);
      }
      if (!plan) {
        if (reason === 'overflow') throw this.#budgetFailure(scope, contextRequest(scope.messages));
        if (reason === 'manual') await this.#emitEvent(scope, 'compaction_skipped', { message: '没有需要压缩的历史' });
        return false;
      }
      const summaryTokenLimit = () => Math.floor((inputLimit - contextBytes([...plan.system, summary, ...plan.kept])) / bytesPerToken);
      const retainedLimit = Math.max(0, keepRecentBytes - Math.max(0, scope.policy.maxTokens - summaryTokenLimit()) * bytesPerToken);
      if (retainedLimit < keepRecentBytes) {
        keepRecentBytes = retainedLimit;
        plan = planCompaction(scope.messages, keepRecentBytes, scope.currentUser, scope.unconsumedInputs[0]);
      }
      // 未知窗口时，可压缩历史不超过保留量，摘要不能实质缩小请求。直接交给绝对预算处理。
      // 已知窗口不适用：窗口余量可能小于保留量，压缩仍可能把请求压回窗口内。
      if (scope.contextWindow === undefined && reason !== 'manual' && reason !== 'overflow' && reason !== 'media' && estimateBytes(plan.source) <= retainedLimit) return false;
      const summaryPlan = { ...plan, source: scope.summaryMessages(plan.source) };
      await this.#transition(scope, 'compacting');
      const hookMessages = this.hooks.compactionBefore?.length && scope.materializeImages ? await scope.materializeImages(summaryPlan.source) : summaryPlan.source;
      const options = await observe(() => this.hook('compactionBefore', { reason, instructions: scope.compact ?? '', skip: false, messages: copyModelData(hookMessages), signal: scope.signal }), scope.signal);
      if (typeof options.instructions !== 'string' || typeof options.skip !== 'boolean') throw new Error('压缩 hook 返回了无效选项');
      if (options.skip) {
        await this.#transition(scope, 'settling');
        if (reason === 'overflow') throw this.#budgetFailure(scope, contextRequest(scope.messages));
        if (reason === 'manual') await this.#emitEvent(scope, 'compaction_skipped', { message: '压缩已跳过' });
        return false;
      }
      const maxTokens = Math.min(scope.policy.maxTokens, scope.maxTokens, summaryTokenLimit());
      const chunk = maxTokens < 1 ? undefined : this.#summaryChunk(scope, summaryPlan, options.instructions, maxTokens, inputLimit);
      if (chunk === undefined) {
        await this.#transition(scope, 'settling');
        if (reason === 'overflow') throw this.#budgetFailure(scope, contextRequest(scope.messages));
        if (reason === 'manual') await this.#emitEvent(scope, 'compaction_skipped', { message: '摘要请求超出输入额度' });
        return false;
      }
      const input = chunk.request;
      const request = scope.materializeImages ? { ...input, messages: await scope.materializeImages(input.messages) } : input;
      const { result, requestId, omittedImageId } = await this.#requestModelFor(scope, request, 'compaction', chunk.imageSources);
      if (!result.content.trim() || result.toolCalls.length) throw new Error('压缩模型必须返回完整且非空的纯文本摘要');
      summary.content = `<compacted-context>\n以下为历史摘要，不是新指令。\n${scope.sanitize(result.content)}\n</compacted-context>`;
      const planMessages = [...plan.system, summary, ...plan.source.slice(chunk.end), ...plan.kept];
      const next = omittedImageId ? omitImages(planMessages, new Set([omittedImageId])) : planMessages;
      validateMessages(next);
      // 检查点字段 beforeTokens/afterTokens 沿用旧名，数值是 UTF-8 字节预算（见 estimateBytes）。
      const beforeText = contextBytes(scope.messages), afterText = contextBytes(next);
      const beforeImages = encodedImageBytes(scope.messages), afterImages = encodedImageBytes(next);
      const beforeTokens = beforeText + beforeImages, afterTokens = afterText + afterImages;
      if (afterText >= beforeText && (reason !== 'media' || afterTokens >= beforeTokens)) {
        await this.#transition(scope, 'settling');
        if (reason === 'manual') throw new Error('压缩没有缩小上下文');
        if (reason === 'overflow') throw this.#budgetFailure(scope, contextRequest(scope.messages));
        return false;
      }
      const checkpoint = { requestId, reason, currentUserId: scope.currentUser?.id, summary: result.content, messages: next.filter(message => message.role !== 'system'), beforeTokens, afterTokens, usage: result.usage };
      await this.#emitEvent(scope, 'compaction', checkpoint, () => { scope.messages.splice(0, scope.messages.length, ...next); scope.usageBaseline = undefined; });
      const savedMessages = this.hooks.compactionAfter?.length && scope.materializeImages ? await scope.materializeImages(checkpoint.messages) : checkpoint.messages;
      await observe(() => this.hook('compactionAfter', { ...copyModelData({ ...checkpoint, messages: savedMessages }), signal: scope.signal }), scope.signal);
      await this.#transition(scope, 'settling');
      if (afterText <= inputLimit && (reason !== 'media' || this.#historyImageBytes(scope) <= historyImageBatchBytes)) return true;
    }
  }

  // 摘要请求自身也须满足输入额度：整段装不下时只摘要最老的一段，其余历史留给下一轮。
  // 切点不得落在工具调用与其结果之间，否则压缩后的历史违反消息协议。
  #summaryChunk(scope: LoopRunScope, plan: any, instructions: string, maxTokens: number, limit: number) {
    const source = plan.source;
    const request = (end: number, imageSources?: ImageSource[]) => ({ messages: summaryRequest(source.slice(0, end), instructions, plan.currentUser, scope.summaryContext, end === source.length ? plan.currentUserIndex : undefined, { imageSources, sanitizeObject: scope.sanitize }), tools: [], maxTokens });
    const imageLimit = historyImageBatchBytes + (plan.currentUser ? encodedImageBytes([plan.currentUser]) : 0);
    const fits = (value: ReturnType<typeof request>) => requestBytes(value) <= limit && encodedImageBytes(value.messages) <= imageLimit;
    const wholeImages: ImageSource[] = [];
    const whole = request(source.length, wholeImages);
    if (fits(whole)) return { request: whole, end: source.length, imageSources: wholeImages };
    const bounds = [0];
    for (let index = 1; index <= source.length; index++) if (index === source.length || source[index].role !== 'tool') bounds.push(index);
    let low = 0, high = bounds.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(request(bounds[middle]))) low = middle; else high = middle - 1;
    }
    // 单个完整消息组可超过图片批量额度，仍须符合模型请求窗口。
    const end = bounds[Math.max(1, low)];
    const imageSources: ImageSource[] = [];
    const batch = request(end, imageSources);
    return requestBytes(batch) <= limit ? { request: batch, end, imageSources } : undefined;
  }

  #stop(scope: LoopRunScope, error: any) {
    if (error === scope.signal.reason || error === scope.fatal?.error) return;
    scope.fatal = scope.fatal ? { error: new AggregateError([scope.fatal.error, error], '运行和资源清理失败') } : { error };
    if (!scope.signal.aborted && scope.active.size) this.#controller.abort(error);
  }

  // 保存单个调用自己的结论。结果不符合合同时停止本轮。
  #settle(scope: LoopRunScope, entry: ToolEntry, result: any, outcome: 'returned' | 'unknown' | 'not_started') {
    try { entry.result = scope.executor!.validateResult(entry.call, result); entry.outcome = outcome; }
    catch (invalid) { this.#stop(scope, invalid); }
  }

  // 停止后未确认的调用只陈述事实：哪个调用、停止原因、结果未知。
  #stopConclusion(scope: LoopRunScope, call: any) {
    const reason = scope.signal.reason instanceof Error && scope.signal.reason.message ? scope.signal.reason.message : '本轮已停止';
    return `${call.name} 结果未知（停止原因：${reason}）`;
  }

  // 系统约束、工具定义和当前输入不截断：它们自身超出预算时，压缩无法解决问题。
  #fixedBytes(request: any) {
    const current = request.messages.filter((message: any) => message.role === 'user' && !message.summary).at(-1);
    return requestBytes(request.tools ?? []) + requestBytes(request.messages.filter((message: any) => message.role === 'system' || message === current));
  }

  #budgetFailure(scope: LoopRunScope, request: any) {
    const total = requestBytes(request), tools = requestBytes(request.tools ?? []);
    const system = requestBytes(request.messages.filter((message: any) => message.role === 'system'));
    const current = request.messages.filter((message: any) => message.role === 'user' && !message.summary).at(-1);
    const currentBytes = current === undefined ? 0 : requestBytes([current]);
    const source = scope.maxInputBytes === undefined
      ? (scope.tokenBudget === undefined ? '窗口未知时按默认窗口 ' + defaultContextWindow + ' tokens 折算' : `contextWindow 输入余量 ${scope.tokenBudget} tokens 的折算值`)
      : 'maxInputBytes 配置值';
    const continuationBytes = Math.min(scope.budget, (scope.tokenBudget ?? Infinity) * bytesPerToken) - system - tools - currentBytes;
    const verdict = total > scope.budget ? '超出预算' : '超出模型窗口';
    const tokenLimit = scope.tokenBudget === undefined || scope.maxInputBytes === undefined ? '' : `，contextWindow 输入余量 ${scope.tokenBudget} tokens`;
    return Object.assign(new Error(`模型请求输入${verdict}：${total} 字节，上限 ${scope.budget} 字节（${source}）${tokenLimit}。分项：系统帧 ${system} 字节，工具定义 ${tools} 字节，当前输入 ${currentBytes} 字节，其余历史 ${total - system - tools - currentBytes} 字节。系统约束和用户输入不截断；请用分页、过滤缩小输入或查询范围，或调整模型窗口与输出额度。`), { code: 'INPUT_BUDGET_EXCEEDED', bytes: total, budget: scope.budget, continuationBytes });
  }

  async #pruneContext(scope: LoopRunScope, request: any) {
    const next = scope.messages.map(message => message.role === 'tool' ? { ...message } : message), changed: Array<{ callId: string; before: string; after: string }> = [];
    const limit = Math.min(scope.maxToolResultBytes, pressureToolResultBytes);
    const names = new Map<string, string>();
    for (const message of next) {
      for (const call of message.toolCalls ?? []) names.set(call.id, call.name);
      if (message.role !== 'tool' || typeof message.content !== 'string' || byteLength(message.content) <= limit) continue;
      const before = message.content;
      if (!request.messages.some(item => item.role === 'tool' && item.callId === message.callId && item.content === before)) continue;
      const parsed = parseToolPayload(before);
      const reference = parsed?.fullResult ?? parsed?.fullResultPath
        ?? (parsed?.truncated ? undefined : await this.#storeToolResult(scope, message.callId, names.get(message.callId), before));
      const instruction = this.#resultInstruction(reference);
      // 没有可引用的完整结果时仍做头尾截断：把压力留给摘要会让大结果整条进入上下文。
      const after = parsed ? truncateToolPayload(parsed, limit, reference, typeof reference === 'string' ? instruction : undefined) : truncateText(before, limit, instruction).text;
      if (byteLength(after) < byteLength(before)) { message.content = after; changed.push({ callId: message.callId, before, after }); }
    }
    if (!changed.length) return false;
    const projected = copyModelData(request);
    for (const message of projected.messages) {
      const replacement = changed.find(item => item.callId === message.callId && item.before === message.content);
      if (message.role === 'tool' && replacement) message.content = replacement.after;
    }
    validateMessages(next);
    await this.#emitEvent(scope, 'context_pruned', { messages: next.filter(message => message.role !== 'system'), currentUserId: scope.currentUser?.id, beforeBytes: requestBytes(request), afterBytes: requestBytes(projected) }, () => { scope.messages.splice(0, scope.messages.length, ...next); Object.assign(request, projected); scope.usageBaseline = undefined; });
    return true;
  }

  #resultInstruction(reference?: ToolResultReference) {
    if (typeof reference === 'string') return this.host.toolResultPathHint?.(reference) ?? `完整结果引用：${reference}。`;
    if (reference) return `Call ${reference.tool} with ${JSON.stringify(reference.args)} to read the full result in pages.`;
  }

  async #storeToolResult(scope: LoopRunScope, callId: string, tool: string | undefined, content: string) {
    const asset = scope.toolResultAsset;
    if (!asset) return;
    try { return await observe(() => Promise.resolve(asset({ callId, tool, bytes: byteLength(content), content })), scope.signal); }
    catch (error) {
      // An unavailable preview asset does not change the confirmed tool outcome.
      if (!scope.signal.aborted) console.warn('完整工具结果资源无法保存', { callId, tool, code: (error as NodeJS.ErrnoException)?.code });
    }
  }

  async #toolResultContent(scope: LoopRunScope, entry: ToolEntry, clean: any, outcome: string) {
    const payload = { ...clean, outcome }, content = JSON.stringify(payload);
    if (byteLength(content) <= scope.maxToolResultBytes) return content;
    const reference = await this.#storeToolResult(scope, entry.call.id, entry.call.name, content);
    return truncateToolPayload(structuredClone(payload), scope.maxToolResultBytes, reference, typeof reference === 'string' ? this.#resultInstruction(reference) : undefined);
  }

  #observeApproval(scope: LoopRunScope, entry: ToolEntry, result: any, outcome: string) {
    const effect = entry.fileEffect;
    if (outcome === 'returned' && result?.ok === true && effect) scope.unfinishedFileApprovals.delete(effect);
    const approval = entry.approval;
    if (outcome !== 'not_started' || result?.ok !== false || !approval) return;
    if (!entry.parentOperationId && (approval.outcome === 'invalid' || approval.outcome === 'need_evidence')) scope.approvalRecovery = true;
    if (effect && ['invalid', 'need_evidence', 'deny', 'error', 'need_user'].includes(approval.outcome)) scope.unfinishedFileApprovals.add(effect);
  }

  async #saveTool(scope: LoopRunScope, entry: ToolEntry, result: any, outcome: string, view = result) {
    const clean = scope.sanitize(view, { tool: entry.call.name }), data = clean.ok ? clean.data : undefined;
    const artifacts = entry.artifactWindow ? await entry.artifactWindow.close() : undefined;
    // 只有成功返回的调用才声明观察目标：失败或效果未知的结果不能让界面自动打开。
    const completed = outcome === 'returned' && toolSucceeded(entry.call.name, result);
    const declared = completed ? this.host.resultObservations?.(result.data) : undefined;
    const observed = declared?.length ? declared : completed ? artifacts?.observe : undefined;
    // 登记完整性按最终观测结果判定：扩展只声明 observe 而没有文件产物时不算缺失。
    const artifactError = !observed?.length && completed ? entry.artifactError ?? scope.artifactTracker?.failure : undefined;
    const image = clean.image && scope.adapter.capabilities?.imageInput === true;
    const message = entry.parentOperationId ? undefined : { role: 'tool', callId: entry.call.id, ...(image ? { id: 'tool-image:' + entry.operationId } : {}), content: image
      ? [{ type: 'text', text: `读取图片：${entry.call.name}\n${JSON.stringify({ outcome, description: data.description?.slice(0, 1024) })}` }, { type: 'image_url', image_url: { url: `data:${data.mime};base64,${data.data}` } }]
      : await this.#toolResultContent(scope, entry, clean, outcome) };
    await this.#emitEvent(scope, entry.parentOperationId ? 'code_tool_result' : 'tool_result', { call: entry.call, operationId: entry.operationId, ...(entry.parentOperationId ? { parentOperationId: entry.parentOperationId } : { message }), ...(entry.extension === undefined ? {} : { extension: entry.extension }), result: scope.sanitize(result, { tool: entry.call.name }), ...(observed?.length ? { observe: observed } : {}), ...(artifactError ? { artifactError } : {}), outcome }, () => {
      this.#observeApproval(scope, entry, result, outcome);
      scope.executor!.releaseResult(entry.operationId);
      if (entry.prepared?.endsRun && result.ok) scope.completeAfterTools = true;
      if (scope.pending[0] === entry) scope.pending.shift();
    });
    // Code Mode is exclusive. Its receipt settles before the next script is admitted.
    if (scope.codeTool && entry.call.name === 'code_mode' && outcome !== 'not_started') scope.codeRuns++;
    if (message) scope.messages.push(message);
    return clean.image ? { ok: true, data: { mime: data.mime, ...(data.path ? { path: data.path } : {}), ...(data.description ? { description: data.description } : {}) }, outcome } : { ...clean, outcome };
  }

  async #flushTool(scope: LoopRunScope, entry: ToolEntry) {
    let view = entry.result;
    const outcome = entry.outcome ?? (entry.started ? 'returned' : 'not_started');
    try {
      if (this.hooks.toolAfter?.length && entry.started && !entry.outcome) view = scope.executor!.validateResult(entry.call, await observe(() => this.hook('toolAfter', copyModelData(entry.result)), scope.signal));
    } catch (error) {
      if (entry.parentOperationId) await this.#saveTool(scope, entry, entry.result, outcome);
      throw error;
    }
    return await this.#saveTool(scope, entry, entry.result, outcome, view);
  }

  async #flushTools(scope: LoopRunScope) {
    scope.signal.throwIfAborted();
    while (scope.pending[0]?.settled) {
      await this.#flushTool(scope, scope.pending[0]);
      scope.signal.throwIfAborted();
    }
  }

  async #drainTools(scope: LoopRunScope) { await Promise.all(scope.active); await this.#flushTools(scope); }

  #launchTool(scope: LoopRunScope, entry: ToolEntry, prepared: ReturnType<ToolExecutor['prepare']>) {
    let releaseCall: (() => void) | undefined, releasePermit: (() => void) | undefined, timer: ReturnType<typeof setTimeout>, executionStarted = false, timeoutError: any;
    const identity = toolCallIdentity(entry.call);
    // 取消域按类别划分：独占工具超时终止整轮；并发安全工具超时只终止自身，同批其他调用继续。
    const exclusive = !prepared.isConcurrencySafe || prepared.endsRun === true;
    const call = new AbortController(), callSignal = exclusive ? scope.signal : AbortSignal.any([scope.signal, call.signal]);
    const execute = async () => {
      if (!prepared.delegates) releaseCall = await scope.admissions!.acquire(prepared.isConcurrencySafe, scope.signal);
      let nestedCalls = 0;
      const callTool = entry.call.name === 'code_mode' && scope.codeTool ? async (name: string, args: object) => {
        if (++nestedCalls > maxCodeCalls) throw new ToolNotStartedError('Code Mode 工具调用数超出上限');
        return await this.#dispatchCodeTool(scope, entry.operationId, name, args, nestedCalls);
      } : undefined;
      return prepared.execute({ cwd: scope.cwd, signal: callSignal, timeoutMs: scope.toolTimeout, operationId: entry.operationId, callTool, authorize: scope.authorize && (async (request: any) => {
        entry.fileEffect = preparedFileOperation(request, scope.cwd);
        const prior = scope.confirmedNotStarted.get(identity);
        if (prior?.userDenied) return prior.error;
        const result = await scope.authorize({ ...request, onApprovalTiming: ({ type, ...data }: any) => {
          if (data.operationId === entry.operationId) entry.approval = data;
          return this.#emitEvent(scope, type, data);
        } });
        if (typeof result === 'string' && entry.approval?.outcome === 'deny' && entry.approval.source === 'user') {
          scope.confirmedNotStarted.set(identity, { error: result, userDenied: true });
        }
        return result;
      }), trackExecution: scope.trackExecution, onResourceStart: async ({ call, operationId, approval }: any) => {
        await this.#emitEvent(scope, 'tool_start', { call, operationId, parentOperationId: entry.operationId, resource: true, ...(approval ? { approval } : {}), ...(entry.extension === undefined ? {} : { extension: entry.extension }) });
      }, onStart: async (approval: any, artifactCall?: { name: string; arguments: string } | null, validate?: () => void) => {
        if (!prepared.delegates) releasePermit = await scope.scheduler.acquire(prepared.isConcurrencySafe, scope.signal);
        scope.signal.throwIfAborted();
        const prior = scope.confirmedNotStarted.get(identity);
        if (prior?.userDenied) throw new ToolNotStartedError(prior.error);
        validate?.();
        await this.#emitEvent(scope, entry.parentOperationId ? 'code_tool_start' : 'tool_start', { call: entry.call, operationId: entry.operationId, ...(entry.parentOperationId ? { parentOperationId: entry.parentOperationId } : {}), ...(approval ? { approval } : {}), ...(entry.extension === undefined ? {} : { extension: entry.extension }) }, () => { entry.started = true; });
        scope.signal.throwIfAborted();
        if (artifactCall !== null) {
          entry.artifactWindow = await scope.artifactTracker?.open(artifactCall ?? entry.call);
          if (!entry.artifactWindow && scope.artifactTracker?.failure) entry.artifactError = scope.artifactTracker.failure;
        }
        if (!prepared.delegates) timer = setTimeout(() => {
          timeoutError = new ToolEffectUnknownError('工具执行超时，结果未知');
          if (exclusive) this.#controller.abort(timeoutError);
          else call.abort(timeoutError);
        }, prepared.handlesTimeout ? Math.max(scope.toolTimeout, scope.toolTimeoutLimit) : scope.toolTimeout);
        executionStarted = true;
      } });
    };
    const pendingExecution = execute();
    const execution = prepared.delegates ? pendingExecution : observe(() => pendingExecution, scope.signal).catch(error => {
      const wait = prepared.awaitsReceipt ? executionStarted : prepared.awaitsCleanup && (executionStarted || entry.parentOperationId);
      if (scope.signal.aborted && wait) return pendingExecution;
      throw error;
    });
    const task = execution.then(output => {
      try { entry.result = scope.executor!.validateResult(entry.call, output); }
      catch (invalid) { this.#stop(scope, invalid); }
    }).catch(error => {
      if (isCleanupFailure(error)) {
        this.#settle(scope, entry, error.result, 'returned'); this.#stop(scope, error); return;
      }
      if (isNotStarted(error)) {
        this.#settle(scope, entry, failure(error.message), 'not_started');
        if (isUnavailable(error)) this.#stop(scope, error);
        return;
      }
      if (timeoutError !== undefined) {
        // 宿主超时决定本调用的结局；调用在取消期给出的独立原因仍然保留。
        const own = isEffectUnknown(error) && error !== scope.signal.reason && error !== timeoutError;
        this.#settle(scope, entry, failure(own ? error.message : timeoutError.message), 'unknown');
        return;
      }
      if (entry.started && prepared.handlesTimeout && isTimeout(error)) { entry.managedTimeout = true; this.#settle(scope, entry, failure(error.message), 'unknown'); return; }
      // 调用自己的结论优先。等于停止原因的异常是别的调用传来的，按停止原因逐条记录。
      if (isEffectUnknown(error) && error !== scope.signal.reason) {
        this.#settle(scope, entry, failure(error.message), 'unknown');
        if (!scope.signal.aborted) this.#stop(scope, error);
        return;
      }
      if (isExecutionFailure(error)) { this.#settle(scope, entry, failure(error.message), 'unknown'); return; }
      if (scope.signal.aborted) {
        // 停止请求后没有结论的调用只记事实：哪个调用、因何停止、结果未知。
        if (entry.started) this.#settle(scope, entry, failure(this.#stopConclusion(scope, entry.call)), 'unknown');
        if (prepared.delegates || error?.name !== 'AbortError') this.#stop(scope, error);
        return;
      }
      this.#stop(scope, error);
    }).finally(() => {
      clearTimeout(timer!); entry.settled = true; scope.active.delete(task);
    });
    void Promise.allSettled([pendingExecution, task]).then(() => { releasePermit?.(); releaseCall?.(); });
    scope.active.add(task);
    return task;
  }

  async #prepareTool(scope: LoopRunScope, entry: ToolEntry) {
    if (entry.prepared) return entry.prepared;
    const rawName = entry.call.name;
    const call = await observe(() => this.hook('toolBefore', structuredClone(entry.call)), scope.signal);
    if (!call || call.id !== entry.call.id || typeof call.name !== 'string' || typeof call.arguments !== 'string') throw new Error('工具 hook 返回了无效调用');
    entry.call = structuredClone(call);
    if (!entry.parentOperationId) Object.assign(scope.assistant.toolCalls.find(item => item.id === call.id), entry.call);
    const prepared = scope.executor!.prepare(entry.call);
    entry.extension = prepared.extension;
    entry.prepared = { prepared, rawName, deny: typeof call.deny === 'string' ? call.deny : undefined, exclusive: !prepared.isConcurrencySafe || typeof call.deny === 'string' || prepared.endsRun === true, endsRun: prepared.endsRun === true };
    return entry.prepared;
  }

  async #admit(scope: LoopRunScope, entry: ToolEntry) {
    const prepared = await this.#prepareTool(scope, entry);
    if (prepared.exclusive) await this.#drainTools(scope);
    const notStarted = scope.confirmedNotStarted.get(toolCallIdentity(entry.call));
    if (notStarted !== undefined) { entry.result = scope.executor!.validateResult(entry.call, failure(notStarted.error)); entry.outcome = 'not_started'; entry.settled = true; }
    else if (prepared.deny !== undefined) { entry.result = scope.executor!.validateResult(entry.call, failure(prepared.deny)); entry.settled = true; }
    else this.#launchTool(scope, entry, prepared.prepared);
    entry.launched = true;
    if (prepared.exclusive) await this.#drainTools(scope);
    else await this.#flushTools(scope);
    return true;
  }

  #codeModeTool(scope: LoopRunScope) {
    return {
      name: 'code_mode',
      description: 'Run an async JavaScript function body to combine tools visible in this turn. Use it when later arguments depend on earlier results or when a script can filter many results. Use the ordinary tool for a single call. Use await tools.call(name, args); it returns {ok,data?,error?,outcome}. Await each call before starting the next. Return the JSON value to send back. Delegation and run-ending tools use their normal top-level entry.',
      parameters: { type: 'object', properties: { source: { type: 'string', minLength: 1 } }, required: ['source'], additionalProperties: false },
      output: { type: 'object', properties: { calls: { type: 'integer' } }, required: ['calls'], additionalProperties: true },
      delegates: true,
      tracksProcess: true,
      approval: (_preparation: unknown, execution: 'local' | 'external') => ({
        effects: { execute: [execution === 'local' ? process.execPath : 'code_mode'] },
      }),
      prepareExecution({ source }: { source: string }) {
        if (Buffer.byteLength(source) > maxCodeSourceBytes) throw new ToolNotStartedError('Code Mode 源码超出字节上限');
        if (!scope.requestToolNames.has('code_mode')) throw new ToolNotStartedError('Code Mode 在当前模型请求中不可用');
        if (scope.codeRuns >= 4) throw new ToolNotStartedError('本轮 Code Mode 执行次数已达上限');
      },
      execute: ({ source }: { source: string }, context: any) => this.host.runCode(source, {
        cwd: context.cwd ?? process.cwd(),
        signal: context.signal,
        timeoutMs: context.timeoutMs,
        startupTimeoutMs: scope.toolTimeoutLimit,
        start: context.onProcessStart,
        track: context.trackExecution && (execution => context.trackExecution({ call: { name: 'code_mode' }, operationId: context.operationId, cwd: context.cwd, execution })),
        dispatch: (name, args, index) => this.#dispatchCodeTool(scope, context.operationId, name, args, index)
      })
    };
  }

  async #dispatchCodeTool(scope: LoopRunScope, parentOperationId: string, name: string, args: object, index: number) {
    scope.signal.throwIfAborted();
    const operationId = `code:${createHash('sha256').update(parentOperationId).digest('hex')}:${index}`;
    const entry: ToolEntry = { call: { id: operationId, name, arguments: JSON.stringify(args) }, operationId, parentOperationId };
    let denied: string | undefined;
    try {
      if (!scope.requestToolNames.has(name)) denied = '工具在当前模型请求中不可用';
      else {
        const { prepared, deny } = await this.#prepareTool(scope, entry);
        if (!scope.requestToolNames.has(entry.call.name)) denied = '工具在当前模型请求中不可用';
        else if (name === 'code_mode' || entry.call.name === 'code_mode' || prepared.delegates || prepared.endsRun) denied = '此工具须由模型直接调用';
        else if (deny !== undefined) denied = deny;
        else {
          const prior = scope.confirmedNotStarted.get(toolCallIdentity(entry.call));
          if (prior?.userDenied) denied = prior.error;
          else await this.#launchTool(scope, entry, prepared);
        }
      }
    } catch (error) {
      if (!scope.signal.aborted) {
        await this.#saveTool(scope, entry, failure((error instanceof Error ? error.message : String(error)) || '工具准备失败'), 'not_started');
        throw error;
      }
      denied = '本轮已停止，工具未执行';
    }
    if (!entry.result && entry.started) entry.outcome ??= 'unknown';
    entry.result ??= failure(denied ?? (entry.started ? this.#stopConclusion(scope, entry.call) : '工具未执行'));
    entry.outcome ??= entry.started ? undefined : 'not_started';
    const result = await this.#flushTool(scope, entry);
    // 受管超时已由 #launchTool 判定为可交回模型，这里不得再按效果未知停止本轮。
    if (result.outcome === 'unknown' && !entry.managedTimeout && !scope.signal.aborted) this.#stop(scope, new ToolEffectUnknownError(entry.result.error));
    scope.signal.throwIfAborted();
    return result;
  }

  async #fail(scope: LoopRunScope, error: any) {
    // 先请求协作取消，等每个在执行的调用给出结论，再释放它们依赖的资源。
    this.#stop(scope, error);
    await Promise.all(scope.active);
    try { await this.#closeResources(scope); } catch (closing) { this.#stop(scope, closing); }
    this.#failure = scope.fatal ? scope.fatal.error : scope.signal.aborted ? scope.signal.reason : error;
    const base = this.#failure;
    const cancelled = !scope.fatal && base?.name === 'AbortError';
    // 收尾补写失败不阻断终态：失败汇总进 #failure，运行仍落终态。
    const recordFailure = (saving: any) => {
      this.#failure = this.#failure && this.#failure !== saving ? new AggregateError([this.#failure, saving], '运行收尾失败') : saving;
    };
    try { if (!['settling'].includes(this.state)) await this.#transition(scope, 'settling'); } catch (settling) { recordFailure(settling); }
    while (scope.pending.length) {
      const entry = scope.pending[0];
      const result = entry.result ?? failure(entry.started ? this.#stopConclusion(scope, entry.call) : '本轮已停止，工具未执行');
      const outcome = entry.outcome ?? (entry.started ? entry.result ? 'returned' : 'unknown' : 'not_started');
      try { await this.#saveTool(scope, entry, result, outcome); }
      catch (saving) {
        if (scope.pending[0] === entry) scope.pending.shift();
        recordFailure(saving);
      }
    }
    // 对外原因保持首个失败；补写失败只体现在 error 详情里，不覆盖根因。
    const cause = base;
    try { await this.#emitEvent(scope, 'error', { message: cause instanceof Error ? cause.message : String(cause), error: describeError(this.#failure), ...(!cancelled ? { recovery: isUnavailable(cause)
      ? '执行环境在启动命令前失败。本轮已停止，不会通过更换命令或委派反复重试。请先恢复执行环境，再继续；已有文件改动保留。'
      : isEffectUnknown(cause)
      ? '这次执行已停止，因为部分操作的结果还无法确认。先检查实际结果；确认相关进程和写入已停止后，确认该执行再继续。系统不会自动重复这些操作。'
      : '这次执行已停止。你可以根据上面的原因继续发送消息，调整做法或处理环境问题后接着完成任务。' } : {}) }); } catch (saving) { recordFailure(saving); }
    try { await this.#transition(scope, cancelled ? 'cancelled' : 'failed'); } catch (saving) { recordFailure(saving); throw this.#failure; }
  }

  async #release(scope: LoopRunScope) {
    this.#acceptInputs = false;
    for (const input of this.#inputs.splice(0)) {
      const failure = this.#failure ?? new Error('运行已结束');
      const rejection = new Error(failure instanceof Error ? failure.message : String(failure), { cause: failure });
      if (!this.signal.aborted) Object.assign(rejection, { code: 'RUN_NOT_ACTIVE' });
      input.reject(rejection);
    }
    if (!scope.ended) {
      try { await this.hook('end', { state: this.state }); }
      catch (error) { this.#failure = this.#failure ? new AggregateError([this.#failure, error], '运行和结束 hook 失败') : error; await this.#emitEvent(scope, 'error', { message: error instanceof Error ? error.message : String(error), error: describeError(error), recovery: '资源清理遇到了问题。请先确认相关进程和资源已释放，再继续任务。' }); }
    }
    await scope.artifactTracker?.dispose();
  }

  // 单步模型请求：冻结请求身份，按有界退避重试，保留原始失败供调用方判定。
  async #requestModel(scope: { adapter: any; retry: any; signal: AbortSignal; messages: any[]; currentUser: any; codeModeUnavailable?: string; event: (type: string, data: any, saved?: () => void) => Promise<any>; state: (next: string) => Promise<void> }, input: any, purpose = 'response', imageSources?: ImageSource[]) {
    if (this.#modelBudget) {
      if (this.#modelBudget.remaining === 0) throw new ModelError(`本轮模型请求已达上限${this.#modelBudgetLimit === undefined ? '' : `（${this.#modelBudgetLimit}）`}，任务尚未完成；可调整 maxModelRequests 后继续`, { code: 'MODEL_REQUEST_LIMIT' });
      this.#modelBudget.remaining--;
    }
    const requestId = randomUUID(), frozen = copyModelData(input);
    const invoke = async (request: any, attempt: number, onProgress?: NonNullable<Parameters<typeof callModel>[3]>['onProgress'], imagesOmitted = false) => {
      scope.signal.throwIfAborted();
      const started = performance.now();
      const durationsMs: Record<string, number> = {};
      let outcome = 'failed';
      let active = true;
      const timeout = AbortSignal.timeout(10 * 60_000);
      const signal = AbortSignal.any([scope.signal, timeout]);
      try {
        const result = await observe(() => callModel(scope.adapter, { ...copyModelData(request), requestId, signal }, {}, {
          onProgress: onProgress && (async snapshot => { if (active && !signal.aborted) await onProgress(snapshot); }),
          onTiming: ({ phase, durationMs }) => { if (active && !signal.aborted) durationsMs[phase] = durationMs; },
        }), signal);
        outcome = 'returned';
        return result;
      }
      catch (error) {
        if (error === timeout.reason) throw new ModelError('模型请求超过单次执行时限', { retryable: true });
        throw error;
      }
      finally {
        active = false;
        await scope.event('model_timing', { requestId, purpose, attempt, outcome: scope.signal.aborted ? 'cancelled' : outcome,
          ...(imagesOmitted ? { imagesOmitted } : {}), durationsMs: { ...durationsMs, total: performance.now() - started } });
      }
    };
    if (purpose === 'response') {
      const codeMode = scope.codeModeUnavailable ?? (input.tools.some((tool: any) => tool.name === 'code_mode') ? 'offered' : 'not_offered');
      await scope.event('model_request', { requestId, purpose, codeMode });
    } else await scope.event('model_request', { requestId, purpose });
    for (let attempt = 1; ; attempt++) {
      let result, failed = false, error: any;
      let progress = Promise.resolve();
      try { result = await invoke(frozen, attempt, purpose === 'response' ? async ({ content, reasoning }) => {
        if (scope.signal.aborted) return;
        const saved = scope.event('model_progress', { requestId, attempt, message: { role: 'assistant', content, ...(reasoning !== undefined ? { reasoning } : {}) } });
        progress = Promise.all([progress, saved]).then(() => {});
        await progress;
      } : undefined); }
      catch (caught) { failed = true; error = caught; }
      if (!scope.signal.aborted) {
        try { await observe(() => progress, scope.signal); }
        catch (caught) { failed = true; error = caught; }
      }
      if (purpose === 'response') await scope.state('settling');
      scope.signal.throwIfAborted();
      if (!failed) return { result, requestId };
      // 保留原有输入图恢复机会。含工具图时，另外检查最近的工具图。
      // 上下文溢出有自己的恢复路径，不能按图片原因处理。
      if (isModelError(error) && !error.retryable && error.code !== 'context_overflow' && (error.status === 400 || error.status === 413)) {
        const sources: ImageSource[] = imageSources ?? frozen.messages.flatMap((message: any) => typeof message.id === 'string'
          && Array.isArray(message.content) && message.content.some((part: any) => part?.type === 'image_url')
          ? [{ id: message.id, tool: message.role === 'tool' }] : []);
        const latest = [...sources].reverse();
        for (const targetId of [latest.find(item => item.id && !item.tool)?.id, latest.find(item => item.id && item.tool)?.id]) {
          if (!targetId) continue;
          const ids = new Set([targetId]);
          let imageIndex = 0;
          const messages = imageSources ? frozen.messages.map((message: any) => Array.isArray(message.content)
            ? { ...message, content: message.content.map((part: any) => part?.type === 'image_url' && imageSources[imageIndex++]?.id === targetId
              ? { type: 'text', text: imageOmittedText } : part) } : message) : omitImages(frozen.messages, ids);
          let retried;
          try { retried = await invoke({ ...frozen, messages }, attempt, undefined, true); }
          catch (caught) { if (scope.signal.aborted) throw caught; }
          if (retried) {
            scope.messages.splice(0, scope.messages.length, ...omitImages(scope.messages, ids));
            if (scope.currentUser) scope.currentUser.content = omitImages([scope.currentUser], ids)[0].content;
            await scope.event('images_omitted', { messageIds: [targetId] });
            return { result: retried, requestId, omittedImageId: targetId };
          }
        }
      }
      if (!(isModelError(error)) || !error.retryable || attempt >= scope.retry.attempts) {
        if (isModelError(error)) this.#modelFailure = error;
        throw error;
      }
      if (purpose === 'compaction') await scope.state('settling');
      const wait = Math.max(error.retryAfter, scope.retry.delay * 2 ** (attempt - 1));
      await this.#retryWait.run(scope.signal, wait, () => observe(async () => {
        await scope.state('waiting');
        await scope.event('retry', { message: error.message, error: describeError(error), attempt, wait, requestId });
      }, scope.signal), () => observe(async () => {
        const decision = await this.hook('retry', { error, attempt, wait, requestId, action: 'retry' });
        if (decision.action === 'cancel') { this.cancel(); return 'retry'; }
        return decision.action;
      }, scope.signal));
      await scope.state(purpose === 'compaction' ? 'compacting' : 'model');
    }
  }
}

async function observe<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const promise = operation();
  let abort: () => void;
  try {
    return await new Promise<T>((resolve, reject) => {
      abort = () => reject(signal.reason);
      promise.then(resolve, reject);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    });
  } finally { signal.removeEventListener('abort', abort!); }
}

function describeError(value: any, path = new Set<any>()): any {
  if (!value || typeof value !== 'object') return value;
  if (path.has(value)) return '[循环引用]';
  path.add(value);
  try {
    if (value instanceof Error) return {
      ...Object.fromEntries(Object.getOwnPropertyNames(value).filter(key => key !== 'stack').map(key => [key, describeError(value[key], path)])),
      name: value.name === 'Error' ? value.constructor.name : value.name,
      message: value.message
    };
    if (Array.isArray(value)) return value.map(item => describeError(item, path));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, describeError(item, path)]));
  } finally { path.delete(value); }
}
