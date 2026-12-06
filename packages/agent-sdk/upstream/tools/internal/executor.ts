import { createHash } from 'node:crypto';
import { MIMEType } from 'node:util';
import { isPromise } from 'node:util/types';
import { failure, mediaSchema, type ToolResult } from './result.js';
import { jsonValue, schemaIssue, validateSchema } from './schema.js';
import { ToolExecutionError, ToolEffectUnknownError, ToolNotStartedError, ToolTimeoutError, ToolCleanupError, isEffectUnknown, isNotStarted, isUnavailable, isTimeout, isCleanupFailure, isExecutionFailure } from '../effect-error.js';

function copyJson(value: any): any {
  if (Array.isArray(value)) return value.map(copyJson);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyJson(item)]));
  return value;
}

function findError(error: any, match: (value: any) => boolean, seen = new Set<any>()): any {
  if (!error || typeof error !== 'object' || seen.has(error)) return;
  seen.add(error);
  if (match(error)) return error;
  if (error instanceof AggregateError) for (const item of error.errors) { const found = findError(item, match, seen); if (found) return found; }
  return findError(error.cause, match, seen);
}
function fatalIdentityError(error: any) {
  const found = findError(error, value => value.code === 'AUTH_CHANGED');
  return found === undefined ? undefined : found === error ? error : Object.assign(new Error(found.message, { cause: error }), { code: found.code });
}
function fatalEffectUnknownError(error: any) {
  if (isCleanupFailure(error)) return undefined;
  const found = findError(error, value => isEffectUnknown(value) && !isTimeout(value));
  return found === undefined ? undefined : found === error ? error : new ToolEffectUnknownError(found.message, { cause: error });
}
export type DispatchRequest = { tool: string; args: Record<string, any>; operationId: string; cwd?: string; signal: AbortSignal; timeoutMs: number; authorization?: any; callTool?: (name: string, args: object) => Promise<any> };
export type ToolDispatch = (request: DispatchRequest, execute: () => Promise<ToolResult>) => Promise<ToolResult>;

export class ToolExecutor {
  #tools: Map<string, any>;
  #operations = new Map<string, { identity: string; result?: Promise<any> }>();
  constructor(tools: any[], private readonly dispatch: ToolDispatch = (_request, execute) => execute(), private readonly startOwner: 'tool' | 'dispatcher' = 'tool') {
    this.#tools = new Map();
    this.register(tools);
  }
  register(tools: any[]) {
    const additions = new Map<string, any>();
    for (const tool of tools) {
      if (!tool || typeof tool.name !== 'string' || !tool.name || typeof tool.description !== 'string' || typeof tool.execute !== 'function' || this.#tools.has(tool.name) || additions.has(tool.name)) throw new TypeError('工具定义无效或名称重复');
      validateSchema(tool.parameters); validateSchema(tool.output);
      if (tool.parameters.type !== 'object') throw new TypeError('工具参数 schema 必须是对象');
      if (tool.admit !== undefined && typeof tool.admit !== 'function') throw new TypeError('工具准入必须是函数');
      if (tool.isCleanupComplete !== undefined && typeof tool.isCleanupComplete !== 'function') throw new TypeError('工具清理查询必须是函数');
      if (tool.prepareExecution !== undefined && typeof tool.prepareExecution !== 'function') throw new TypeError('工具准备必须是函数');
      if (tool.requiresIsolation !== undefined && typeof tool.requiresIsolation !== 'boolean') throw new TypeError('工具隔离要求必须是布尔值');
      if (tool.extension !== undefined) jsonValue(tool.extension);
      additions.set(tool.name, {
        name: tool.name, description: tool.description, parameters: structuredClone(tool.parameters), output: structuredClone(tool.output),
        extension: structuredClone(tool.extension), requiresIsolation: tool.requiresIsolation, delegates: tool.delegates,
        handlesTimeout: tool.handlesTimeout, endsRun: tool.endsRun, awaitsCleanup: tool.awaitsCleanup, tracksProcess: tool.tracksProcess, fatalErrors: tool.fatalErrors,
        execute: tool.execute.bind(tool), prepareExecution: tool.prepareExecution?.bind(tool), admit: tool.admit?.bind(tool),
        isCleanupComplete: tool.isCleanupComplete?.bind(tool), isConcurrencySafe: typeof tool.isConcurrencySafe === 'function' ? tool.isConcurrencySafe.bind(tool) : undefined,
      });
    }
    for (const [name, tool] of additions) this.#tools.set(name, tool);
  }
  definitions() { return [...this.#tools.values()].map(({ name, description, parameters }) => structuredClone({ name, description, parameters })); }
  replace(tools: any[]) { this.#tools = new ToolExecutor(tools).#tools; }
  prepare(call: any) {
    if (!call || typeof call.name !== 'string' || typeof call.arguments !== 'string') throw new TypeError('工具调用身份无效');
    const frozen = structuredClone(call), tool = this.#tools.get(frozen.name);
    let args: any, rejected: ToolResult | undefined;
    if (!tool) rejected = failure(`未知工具: ${frozen.name}`);
    else {
      try { args = JSON.parse(frozen.arguments); } catch { rejected = failure('工具参数不是有效 JSON'); }
      if (!rejected) {
        const issue = schemaIssue(tool.parameters, args);
        if (issue) rejected = failure(`工具参数无效：${issue}`);
      }
    }
    let isConcurrencySafe = false;
    if (!rejected) {
      try {
        const classified = tool.isConcurrencySafe?.(structuredClone(args));
        if (isPromise(classified)) classified.catch(() => {});
        isConcurrencySafe = classified === true;
      } catch {}
    }
    return {
      isConcurrencySafe,
      ...(tool?.extension === undefined ? {} : { extension: structuredClone(tool.extension) }),
      delegates: !rejected && tool.delegates === true,
      handlesTimeout: !rejected && tool.handlesTimeout === true,
      endsRun: !rejected && tool.endsRun === true,
      ...(!rejected && this.startOwner === 'dispatcher' ? { awaitsReceipt: true } : {}),
      ...(!rejected && tool.awaitsCleanup === true ? { awaitsCleanup: true } : {}),
      execute: (options: any) => this.#execute(frozen, tool, args, rejected, options)
    };
  }
  // Call only after the run has committed the tool outcome.
  releaseResult(operationId: string) {
    const operation = this.#operations.get(operationId);
    if (operation) delete operation.result;
  }
  async execute(call: any, options: any): Promise<any> {
    return await this.prepare(call).execute(options);
  }
  async #execute(call: any, tool: any, args: any, rejected: ToolResult | undefined, { operationId, authorize, onStart, onResourceStart, trackExecution, callTool, ...context }: any): Promise<any> {
    if (typeof operationId !== 'string' || !operationId) throw new TypeError('工具调用身份无效');
    const { signal, ...values } = context;
    const identityContext = structuredClone(values);
    const identity = createHash('sha256').update(JSON.stringify([call.name, call.arguments, identityContext])).digest('hex');
    let operation = this.#operations.get(operationId);
    if (operation && operation.identity !== identity) throw new Error('同一工具调用身份不能修改工具、参数或上下文');
    if (operation && !operation.result) throw new Error('工具结果已提交，不能再次执行同一身份');
    if (!operation) {
      let resolve: (value: any) => void, reject: (error: any) => void;
      const result = new Promise<any>((yes, no) => { resolve = yes; reject = no; });
      operation = { identity, result };
      this.#operations.set(operationId, operation);
      const invocation = (async () => {
        signal?.throwIfAborted();
        if (rejected) return rejected;
        const prepared = await tool.prepareExecution?.(structuredClone(args), { ...identityContext, signal, operationId });
        let execution: any, started = false, unknown = false, bodyStarted = false, resultPhase = false, invocationError: unknown, returned = false, output: any, authorization: any;
        const processBacked = this.startOwner === 'tool' && !rejected && tool.tracksProcess === true && !prepared?.hostExecution;
        const authorizeEffect = async (previous?: any) => {
          if (!authorize) return;
          const result = await authorize({ ...structuredClone({ call, args, operationId, definition: { description: tool.description, parameters: tool.parameters }, ...(tool.requiresIsolation ? { requiresIsolation: true } : {}), ...(tool.extension === undefined ? {} : { extension: tool.extension }), ...identityContext, ...(prepared?.authorization ? { preparation: prepared.authorization } : {}) }), ...(previous === undefined ? {} : { authorization: previous }), signal });
          signal?.throwIfAborted();
          if (typeof result === 'string') return result;
          authorization = result;
        };
        const track = async (identity?: any) => {
          if (!execution && !tool.delegates) execution = await trackExecution?.({ call, operationId, cwd: identityContext.cwd, execution: identity });
          if (identity && execution) await execution.bind(identity);
        };
        const start = async () => {
          if (started) return;
          const validate = () => {
            const issue = authorization?.validateAtStart?.();
            if (issue) throw new ToolNotStartedError(issue);
          };
          validate();
          if (onStart) await onStart(authorization?.approval, prepared?.artifactCall, validate);
          validate();
          started = true;
        };
        try {
          const initialReason = await authorizeEffect();
          if (initialReason) return failure(initialReason);
          signal?.throwIfAborted();
          const admission = await tool.admit?.({ ...identityContext, signal, operationId });
          if (typeof admission === 'string') return failure(admission);
          if (admission !== undefined && typeof admission !== 'function') throw new TypeError('工具准入结果无效');
          try {
            if (!processBacked) {
              const finalReason = await authorizeEffect(authorization);
              if (finalReason) return failure(finalReason);
              await track();
              await start();
            }
            signal?.throwIfAborted();
            bodyStarted = true;
            const execute = () => tool.execute(structuredClone(args), {
              ...identityContext, signal, operationId, prepared,
              ...(authorization?.commitSignal ? { commitSignal: authorization.commitSignal, validateAtCommit: authorization.validateAtStart } : {}),
              ...(tool.name === 'remove' && authorization?.removalVersion ? { removalVersion: authorization.removalVersion } : {}),
              ...(authorization?.draftWrite ? { draftWrite: authorization.draftWrite } : {}),
              ...(authorize ? { authorize } : {}), ...(onResourceStart ? { onResourceStart } : {}), ...(trackExecution ? { trackExecution } : {}),
              ...(processBacked ? { onProcessStart: async (identity: any) => {
                await track(identity);
                const finalReason = await authorizeEffect(authorization);
                if (finalReason) throw new ToolNotStartedError(finalReason);
                await start();
              } } : trackExecution ? { onProcessStart: track } : {})
            });
            try { output = await this.dispatch({ tool: call.name, args, operationId, cwd: identityContext.cwd, signal, timeoutMs: identityContext.timeoutMs, authorization, callTool }, execute); }
            catch (error) {
              if (fatalIdentityError(error)) throw error;
              if (fatalEffectUnknownError(error)) throw error;
              if (signal?.aborted || tool.delegates || tool.fatalErrors === true || error === undefined || error === null
                || (error instanceof Error && error.name === 'AbortError')
                || isEffectUnknown(error) || isNotStarted(error) || isCleanupFailure(error) || error?.name === 'ToolCleanupError' && Object.hasOwn(error, 'result')) throw error;
              throw new ToolExecutionError(error);
            }
            resultPhase = true;
            jsonValue(output);
            output = copyJson(output); returned = true; return output;
          } finally { admission?.(); }
        } catch (error) {
          const effectUnknown = fatalEffectUnknownError(error);
          const authorizationError = fatalIdentityError(error);
          if (authorizationError) error = authorizationError;
          else if (effectUnknown) error = effectUnknown;
          unknown = bodyStarted && effectUnknown !== undefined;
          if (unknown && tool.isCleanupComplete) {
            try { if (await tool.isCleanupComplete(structuredClone(args)) === true) unknown = false; }
            catch (cleanupError) { const failure = new AggregateError([error, cleanupError], '工具结果未知且清理查询失败'); invocationError = fatalIdentityError(failure) ?? fatalEffectUnknownError(failure) ?? failure; throw invocationError; }
          }
          const bodyFailure = !resultPhase && !signal?.aborted && !unknown && bodyStarted && !tool.delegates && tool.fatalErrors !== true
            && error !== undefined && error !== null && !(error instanceof Error && error.name === 'AbortError')
            && authorizationError === undefined
            && !isEffectUnknown(error) && !isNotStarted(error) && !isCleanupFailure(error) && !(error?.name === 'ToolCleanupError' && Object.hasOwn(error, 'result')) && !isExecutionFailure(error);
          invocationError = bodyFailure ? new ToolExecutionError(error) : error;
          throw invocationError;
        } finally {
          let cleanupError: unknown;
          try { await prepared?.dispose?.(); }
          catch (error) { unknown = true; cleanupError = error; }
          try { if (execution) await (unknown ? execution.unknown() : execution.release()); }
          catch (error) { cleanupError = cleanupError ? new AggregateError([cleanupError, error], '准备与资源清理均失败') : error; }
          if (cleanupError) {
            const failure = returned ? new ToolCleanupError(output, cleanupError) : invocationError === undefined ? cleanupError : new AggregateError([invocationError, cleanupError], '工具执行与清理均失败');
            throw fatalIdentityError(failure) ?? fatalEffectUnknownError(failure) ?? failure;
          }
        }
      })();
      invocation.then(resolve!, reject!);
    }
    return copyJson(await operation.result);
  }
  validateResult(call: any, result: any): ToolResult {
    jsonValue(result);
    const tool = this.#tools.get(call.name);
    if (!result || typeof result.ok !== 'boolean' || Object.keys(result).length !== (result.ok && result.image === true ? 3 : 2)
      || (result.ok ? !Object.hasOwn(result, 'data') || !tool || schemaIssue(tool.output, result.data) !== null
        || (Object.hasOwn(result, 'image') && (result.image !== true || schemaIssue(mediaSchema, result.data) !== null || new MIMEType(result.data.mime).essence !== result.data.mime || !result.data.mime.startsWith('image/') || Buffer.from(result.data.data, 'base64').toString('base64') !== result.data.data))
        : typeof result.error !== 'string' || !result.error)) throw new TypeError(`工具结果不符合合同: ${call.name}`);
    return result;
  }
}
