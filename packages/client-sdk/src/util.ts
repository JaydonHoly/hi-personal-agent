import type { ClientScope, Pending, ServerResult } from './types.js';

export const unavailable = { kind: 'unavailable' } as const;
export const unknown = { kind: 'unknown' } as const;
export const rejected = (code: string): ServerResult<never> => ({ kind: 'rejected', code });
export const ok = <T>(value: T): ServerResult<T> => ({ kind: 'ok', value });
export const isLater = (seq: string, than: string) => BigInt(seq) > BigInt(than);
export const isCounter = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
export const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    const fields = item as Record<string, unknown>;
    return Object.fromEntries(Object.keys(fields).sort().map(key => [key, fields[key]]));
  });
}

const encoder = new TextEncoder();
export function size(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

export function immutable<T>(value: T): T {
  return JSON.parse(canonical(value), (_, item: unknown) =>
    item !== null && typeof item === 'object' ? Object.freeze(item) : item) as T;
}

export const partition = (scope: ClientScope) => JSON.stringify([scope.principalKey, scope.workspaceId]);
export const sameAuthorization = (a: ClientScope, b: ClientScope) =>
  partition(a) === partition(b) && a.authorizationGeneration === b.authorizationGeneration;
export const sameView = (a: ClientScope, b: ClientScope) => sameAuthorization(a, b) && a.viewId === b.viewId;
export const pendingId = (request: Pending) => request.kind === 'input' ? request.input.inputId : request.command.commandId;
export const pendingKey = (request: Pending) => JSON.stringify([partition(request.scope), request.kind, pendingId(request)]);
export const payload = (request: Pending) => canonical(request.kind === 'input' ? request.input : request.command);
export const denied = (code: string) => code === 'UNAUTHENTICATED' || code === 'FORBIDDEN';

export function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

export function retryDelay(attempt: number, retryAfterMs = 0): number {
  const backoff = Math.min(5000, 100 * 2 ** Math.min(attempt, 6));
  return Math.max(retryAfterMs, backoff * (0.5 + Math.random() / 2));
}

export async function attempt<T>(work: () => Promise<ServerResult<T>>): Promise<ServerResult<T>> {
  try { return await work(); }
  catch { return unknown; }
}
