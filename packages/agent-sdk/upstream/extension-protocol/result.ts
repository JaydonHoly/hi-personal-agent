export type ToolResult = { ok: true; data: any; image?: true } | { ok: false; error: string };

// 扩展动作结果。followUp 是宿主信封字段，不属于业务 data，也不进入 output schema。
// 合同：prompt 去除首尾空白后非空，长度 1 至 4096 个码元，不含控制字符。
export type ActionFollowUp = { prompt: string };
export type ActionResult = { ok: true; data: any; followUp?: ActionFollowUp; image?: never }
  | { ok: true; data: any; image: true; followUp?: never } | { ok: false; error: string };

export function actionFollowUp(value: unknown): ActionFollowUp {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'prompt')) throw new TypeError('扩展动作 followUp 无效');
  const prompt = (value as { prompt?: unknown }).prompt;
  if (typeof prompt !== 'string' || !prompt.trim() || /[\p{Cc}\u2028\u2029]/u.test(prompt) || Array.from(prompt).length > 4096) throw new TypeError('扩展动作 followUp 无效');
  return { prompt };
}

export const mediaSchema = { type: 'object', properties: { mime: { type: 'string' }, data: { type: 'string' }, path: { type: 'string' }, description: { type: 'string' } }, required: ['mime', 'data'], additionalProperties: false };

export function success(data: any): ToolResult { return { ok: true, data }; }
export function failure(error: string): ToolResult { return { ok: false, error }; }
export class ToolError extends Error {}

export async function fileResult(operation: () => Promise<any>): Promise<ToolResult> {
  try { return success(await operation()); }
  catch (error) {
    if (error instanceof ToolError || ['ENOENT', 'EEXIST', 'ENOTDIR', 'EISDIR', 'EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'SANDBOX_REJECTED'].includes(error?.code)) return failure(error.message);
    throw error;
  }
}
