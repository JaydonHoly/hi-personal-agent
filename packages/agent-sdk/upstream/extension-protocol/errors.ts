export class ToolEffectUnknownError extends Error { override name = 'ToolEffectUnknownError'; readonly code: string = 'TOOL_EFFECT_UNKNOWN'; }
export class ToolNotStartedError extends Error { override name = 'ToolNotStartedError'; readonly code: string = 'TOOL_NOT_STARTED'; }
export class ToolExecutionUnavailableError extends ToolNotStartedError { override name = 'ToolExecutionUnavailableError'; override readonly code: string = 'TOOL_EXECUTION_UNAVAILABLE'; }
export function notStartedError(message: string, cause: unknown) {
  const Type = (cause as any)?.code === 'SANDBOX_UNAVAILABLE' ? ToolExecutionUnavailableError : ToolNotStartedError;
  return new Type(message, { cause });
}
export class ToolCleanupError extends Error {
  readonly code: string = 'TOOL_CLEANUP';
  override name = 'ToolCleanupError';
  constructor(readonly result: any, cause: unknown) { super('工具已有确认结果，资源清理失败', { cause }); }
}

// Tool body failure. Host phases keep their original error type.
export class ToolExecutionError extends Error {
  readonly code: string = 'TOOL_EXECUTION';
  override name = 'ToolExecutionError';
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

// The tool must confirm that execution has ended before it throws this error.
export class ToolTimeoutError extends ToolEffectUnknownError { override readonly code: string = 'TOOL_TIMEOUT'; }

// 跨包判定用稳定标识：同一文件经不同路径加载时，类对象不相等。
export const isEffectUnknown = (error: any): error is ToolEffectUnknownError => error?.code === 'TOOL_EFFECT_UNKNOWN' || error?.code === 'TOOL_TIMEOUT';
export const isNotStarted = (error: any): error is ToolNotStartedError => error?.code === 'TOOL_NOT_STARTED' || error?.code === 'TOOL_EXECUTION_UNAVAILABLE';
export const isUnavailable = (error: any): error is ToolExecutionUnavailableError => error?.code === 'TOOL_EXECUTION_UNAVAILABLE';
export const isTimeout = (error: any): error is ToolTimeoutError => error?.code === 'TOOL_TIMEOUT';
export const isCleanupFailure = (error: any): error is ToolCleanupError => error?.code === 'TOOL_CLEANUP';
export const isExecutionFailure = (error: any): error is ToolExecutionError => error?.code === 'TOOL_EXECUTION';
