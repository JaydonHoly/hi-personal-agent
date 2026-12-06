import { createClient, mergePageItems } from '@personal-agent/client-sdk';
import type { ClientScope, Focus, Query, ServerResult, Snapshot } from '@personal-agent/client-sdk';
import { createHttpTransport } from '@personal-agent/client-sdk/http';
import type { HostPage } from '@personal-agent/client-sdk/http';
import { pendingStore, read } from './storage.js';

export type Row = Readonly<Record<string, unknown>>;
export const str = (row: Row | undefined, key: string) => typeof row?.[key] === 'string' ? row[key] as string : undefined;
export const object = (value: unknown): Row | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
export const rows = (value: unknown): Row[] => Array.isArray(value) ? value.map(object).filter(item => item !== undefined) : [];
export const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
export const id = (item: Row) => str(item, 'id') ?? '';
export const scopeQuery = (scopeId: string): Query => ({ key: 'scope', args: { id: scopeId }, objectKey: scopeId });
export const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function bootstrap() {
  const context = read<Record<string, unknown>>(sessionStorage, 'personal-agent.bootstrap');
  const principalKey = str(context, 'principalKey');
  const workspaceId = str(context, 'workspaceId');
  const authorizationGeneration = str(context, 'authorizationGeneration');
  const csrf = str(context, 'csrfToken');
  if (!principalKey || !workspaceId || !uuid.test(workspaceId) || !authorizationGeneration || !csrf) return;
  const configuredView = str(context, 'viewId');
  const scope: ClientScope = { principalKey, workspaceId, authorizationGeneration,
    viewId: configuredView && uuid.test(configuredView) ? configuredView : crypto.randomUUID() };
  return { scope, csrf };
}

export function connect(scope: ClientScope, csrf: string) {
  return createClient({
    transport: createHttpTransport({
      baseUrl: location.origin,
      headers: () => ({ 'x-csrf-token': csrf }),
    }),
    pendingStore,
    focusQuery: (focus: Focus) => focus.scopeId ? scopeQuery(focus.scopeId) : undefined,
  });
}
export type Client = ReturnType<typeof connect>;

export function reason(result: Exclude<ServerResult<unknown>, { kind: 'ok' }>) {
  if (result.kind !== 'rejected') return '暂时无法读取';
  return ({
    FORBIDDEN: '权限已失效',
    UNAUTHENTICATED: '会话未认证',
    NOT_FOUND: '原记录不可用',
    STATE_CONFLICT: '状态已变化',
    RECOVERY_REQUIRED: '需要核对原请求',
  } as Record<string, string>)[result.code] ?? result.code;
}

export class Pages {
  private head?: Snapshot<HostPage>;
  private tail: Row[] = [];
  private tailCursor?: string | null;
  private tailPages = 0;
  private pending = new Set<string>();
  error = '';
  olderError = '';

  constructor(readonly query: Query, private readonly field: 'items' | 'timeline', private readonly identity: (row: Row) => string,
    private readonly appendOnly = false) {}

  get value() { return this.head?.value; }
  get items() { return mergePageItems([this.head?.value[this.field] ?? [], this.tail], this.identity); }
  get cursor() { return this.tailCursor === undefined ? this.head?.nextCursor : this.tailCursor; }
  get loading() { return this.pending.size > 0; }

  seed(value: Snapshot<HostPage>) {
    if (this.head?.streamEpoch === value.streamEpoch && BigInt(this.head.asOfSeq) > BigInt(value.asOfSeq)) return false;
    let gap = false;
    if (this.head?.streamEpoch !== value.streamEpoch) {
      this.clearTail();
      this.olderError = '';
    }
    else if (this.appendOnly) {
      const previous = this.head.value[this.field] ?? [];
      const present = new Set(value.value[this.field]?.map(this.identity));
      gap = previous.length > 0 && !previous.some(row => present.has(this.identity(row)));
      if (gap) this.clearTail();
      else if (this.tailCursor !== undefined) this.tail = mergePageItems([previous, this.tail], this.identity);
    }
    this.head = value;
    this.error = '';
    return gap;
  }

  private clearTail() {
    this.tail = [];
    this.tailCursor = undefined;
    this.tailPages = 0;
  }

  revoke() {
    this.head = undefined;
    this.clearTail();
    this.olderError = '';
    this.error = '权限已失效';
  }

  async load(client: Client, signal: AbortSignal, more = false, priority: 'visible' | 'prefetch' = 'visible') {
    const cursor = more ? this.cursor : undefined;
    if (more && !cursor) return;
    const key = cursor ?? '';
    if (this.pending.has(key)) return;
    this.pending.add(key);
    try {
      const result = await client.query({ ...this.query, ...(cursor && { cursor }) }, { signal, priority });
      if (signal.aborted) return;
      if (result.kind !== 'ok') {
        if (cursor) this.olderError = reason(result);
        else this.error = reason(result);
      } else if (cursor) {
        this.tail = mergePageItems([this.tail, result.value.value[this.field] ?? []], this.identity);
        this.tailCursor = result.value.nextCursor;
        this.tailPages++;
        this.olderError = '';
      } else if (!this.appendOnly && this.tailPages && this.head?.streamEpoch === result.value.streamEpoch) {
        const tail: (readonly Row[])[] = [];
        let next = result.value.nextCursor;
        for (let page = 0; page < this.tailPages && next; page++) {
          const older = await client.query({ ...this.query, cursor: next }, { signal, priority });
          if (signal.aborted) return;
          if (older.kind !== 'ok') { this.error = reason(older); return; }
          tail.push(older.value.value[this.field] ?? []);
          next = older.value.nextCursor;
        }
        this.head = result.value;
        this.tail = mergePageItems(tail, this.identity);
        this.tailCursor = next;
        this.tailPages = tail.length;
        this.error = '';
        this.olderError = '';
      } else {
        this.seed(result.value);
      }
    } finally { this.pending.delete(key); }
  }
}
