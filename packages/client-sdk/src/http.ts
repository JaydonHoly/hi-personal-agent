import type { Change, ClientPort, ClientScope, CommandReceipt, Cursor, Focus, InputReceipt, Query,
  ServerResult, Snapshot, StreamFrame } from './types.js';
import { isCounter, isLater, ok, record, rejected, unavailable, unknown } from './util.js';

type Row = Readonly<Record<string, unknown>>;
type List = Readonly<{ items: readonly Row[]; asOfSeq: string; nextCursor: string | null }>;
export type HostWorkbench = Readonly<{
  focus: Focus | null; eventItems: List; taskItems: List; recentChats: List; pendingInputs: readonly InputReceipt[];
}>;
export type HostPage = Readonly<Row & {
  items?: readonly Row[]; timeline?: readonly Row[]; scope?: Row; task?: Row; run?: Row;
  turnId?: string; lastChunkSeq?: string; status?: string;
}>;
export type HostDelta = Row;
export type HttpOptions = Readonly<{
  baseUrl: string | URL;
  fetch?: typeof fetch;
  headers?: (scope: ClientScope, signal: AbortSignal) => HeadersInit | Promise<HeadersInit>;
  maxEventBytes?: number;
}>;
export type HostQueryKey = 'events' | 'tasks' | 'chats' | 'scope' | 'turn.chunks' | 'task.runs'
  | 'run.trace' | 'input' | 'artifact.version' | 'capabilities';

const enc = encodeURIComponent;
const string = (value: unknown) => typeof value === 'string' && value !== '' ? value : undefined;
const segment = (value: unknown) => value === '.' || value === '..' ? undefined : string(value);
const object = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value);
const rows = (value: unknown): value is Row[] => Array.isArray(value) && value.every(object);
const cursorValue = (value: unknown): value is string | null => value === null || typeof value === 'string';

function focus(value: unknown): Focus & { expiresAt?: string } {
  const { focusScopeId: scopeId, focusSeq, expiresAt } = record(value);
  if (!cursorValue(scopeId) || !isCounter(focusSeq)) throw new Error('Invalid Host focus');
  return { scopeId, focusSeq, ...(typeof expiresAt === 'string' && { expiresAt }) };
}

function inputReceipt(value: unknown): InputReceipt {
  const { inputId, status, receivedSeq, boundScopeId, boundTaskId, boundWorkspaceId } = record(value);
  if (typeof inputId !== 'string' || !isCounter(receivedSeq) ||
      (status !== 'RECEIVED' && status !== 'NEEDS_TARGET' && status !== 'BOUND')) throw new Error('Invalid Host input receipt');
  return { inputId, status, receivedSeq, ...(typeof boundScopeId === 'string' && { boundScopeId }),
    ...(typeof boundTaskId === 'string' && { boundTaskId }), ...(typeof boundWorkspaceId === 'string' && { boundWorkspaceId }) };
}

function commandReceipt(value: unknown): CommandReceipt {
  const { commandId, status, targetId, version, changeSeq, linkId, pairCode } = record(value);
  if (typeof commandId !== 'string' || (status !== 'APPLIED' && status !== 'ACCEPTED')) throw new Error('Invalid Host command receipt');
  return { commandId, status, ...(typeof targetId === 'string' && { targetId }),
    ...(isCounter(version) && { version }), ...(isCounter(changeSeq) && { changeSeq }),
    ...(typeof linkId === 'string' && { linkId }), ...(typeof pairCode === 'string' && { pairCode }) };
}

function list(value: unknown): List {
  const { items, asOfSeq, nextCursor } = record(value);
  if (!rows(items) || !isCounter(asOfSeq) || !cursorValue(nextCursor)) throw new Error('Invalid Host collection');
  return { items, asOfSeq, nextCursor };
}

function workbench(value: unknown, epoch: string): Snapshot<HostWorkbench> {
  const board = record(value);
  if (board.streamEpoch !== epoch || !isCounter(board.asOfSeq) || !Array.isArray(board.pendingInputs)) {
    throw new Error('Invalid Host workbench');
  }
  return { streamEpoch: epoch, asOfSeq: board.asOfSeq, value: {
    focus: board.focus === null ? null : focus(board.focus), eventItems: list(board.eventItems), taskItems: list(board.taskItems),
    recentChats: list(board.recentChats), pendingInputs: board.pendingInputs.map(inputReceipt),
  } };
}

function page(value: unknown, epoch: string, floor: Cursor | undefined, query: Query): Snapshot<HostPage> {
  if (!object(value)) throw new Error('Invalid Host page');
  const { asOfSeq, nextCursor, ...data } = value;
  const hasCursor = query.key !== 'input' && query.key !== 'artifact.version' && query.key !== 'capabilities';
  if (hasCursor && (!isCounter(asOfSeq) || !cursorValue(nextCursor) ||
      !(query.key === 'scope' ? rows(data.timeline) : rows(data.items)))) throw new Error('Invalid Host page coverage');
  return { streamEpoch: epoch, asOfSeq: isCounter(asOfSeq) ? asOfSeq : floor?.streamEpoch === epoch ? floor.seq : '0',
    value: data, ...(cursorValue(nextCursor) && { nextCursor }) };
}

function address(request: Query): string | undefined {
  const args = request.args;
  const query = new URLSearchParams();
  const id = segment(args.id);
  let path: string;
  let cursorName = 'cursor';
  switch (request.key) {
    case 'events': case 'tasks': case 'chats':
      if (args.kind !== undefined) return;
      path = `/collections/${request.key}`;
      if (typeof args.filter === 'string') query.set('filter', args.filter);
      if (typeof args.q === 'string') query.set('q', args.q);
      break;
    case 'scope': if (!id) return; path = `/scopes/${enc(id)}`; cursorName = 'before'; break;
    case 'turn.chunks': if (!id) return; path = `/turns/${enc(id)}/chunks`; cursorName = 'before'; break;
    case 'task.runs': if (!id) return; path = `/tasks/${enc(id)}/runs`; break;
    case 'run.trace': if (!id) return; path = `/runs/${enc(id)}/trace`; break;
    case 'input':
      if (!id) return;
      return `/inputs/${enc(id)}${args.include === 'content' ? '?include=content' : ''}`;
    case 'artifact.version': {
      const versionId = segment(args.versionId) ?? id;
      return versionId ? `/artifact-versions/${enc(versionId)}` : undefined;
    }
    case 'capabilities': return args.kind === undefined ? '/capabilities' : undefined;
    default: return;
  }
  if (request.cursor !== undefined) query.set(cursorName, request.cursor);
  query.set('limit', String(request.limit ?? 30));
  return `${path}?${query}`;
}

function queryObjectKey(request: Query) {
  if (request.key === 'artifact.version') return segment(request.args.versionId) ?? segment(request.args.id);
  if (request.key === 'scope' || request.key === 'turn.chunks' || request.key === 'task.runs' || request.key === 'run.trace' ||
      request.key === 'input') return segment(request.args.id);
  return undefined;
}

function affects(request: Query, change: Change<HostDelta>, snapshot?: Snapshot<HostPage>) {
  if (change.kind === 'workspace.view.changed') return false;
  if (request.key === 'events') return change.kind === 'event.changed' || change.kind === 'timeline.added';
  if (request.key === 'tasks') return change.kind === 'task.changed' || change.kind === 'timeline.added';
  if (request.key === 'chats') return change.kind === 'conversation.changed' || change.kind === 'timeline.added';
  if (request.key === 'capabilities') return change.kind === 'access.changed' || change.kind === 'extension.changed';
  const id = request.objectKey ?? queryObjectKey(request);
  return id === change.objectId || (request.key === 'scope' && id === change.scopeId) ||
    (request.key === 'artifact.version' && id === change.data.versionId) ||
    (request.key === 'task.runs' && (id === change.data.taskId ||
      (change.kind === 'run.changed' && (!snapshot || snapshot.value.items?.some(run => run.runId === change.objectId))))) ||
    (request.key === 'run.trace' && (id === change.data.runId || id === change.data.currentRunId ||
      (change.kind === 'task.changed' && (!snapshot || snapshot.value.run?.taskId === change.objectId))));
}

function merge(request: Query, snapshot: Snapshot<HostPage>, changes: readonly Change<HostDelta>[]) {
  let value = snapshot.value;
  if (request.key === 'turn.chunks') {
    let items = value.items ?? [];
    for (const { kind, data } of changes) {
      if (kind === 'turn.changed' && typeof data.status === 'string') {
        value = { ...value, status: data.status };
      } else if (kind === 'turn.chunk' && isCounter(data.chunkSeq) && typeof data.text === 'string') {
        const { chunkSeq, text } = data;
        if (!request.cursor && !items.some(item => item.chunkSeq === chunkSeq)) {
          if (items.length >= (request.limit ?? 30)) return;
          items = [{ chunkSeq, text }, ...items];
        }
        if (!value.lastChunkSeq || isLater(chunkSeq, value.lastChunkSeq)) value = { ...value, lastChunkSeq: chunkSeq };
      } else return;
    }
    value = { ...value, items };
  } else if (request.key === 'scope' && changes.every(change => change.kind === 'turn.chunk')) {
    const timeline = (value.timeline ?? []).map(item => {
      const delta = changes.findLast(change => change.objectId === item.recordId);
      if (!delta || !isCounter(delta.data.chunkSeq)) return item;
      return { ...item, contentRef: { kind: 'turn.chunks', turnId: item.recordId, lastChunkSeq: delta.data.chunkSeq } };
    });
    value = { ...value, timeline };
  } else return;
  return { ...snapshot, asOfSeq: changes.at(-1)!.seq, value };
}

function retryAfter(response: Response, data?: Row) {
  if (typeof data?.retryAfterMs === 'number' && Number.isFinite(data.retryAfterMs) && data.retryAfterMs >= 0) return data.retryAfterMs;
  const value = response.headers.get('Retry-After');
  if (!value) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

async function failure(response: Response, write: boolean): Promise<ServerResult<never>> {
  const body = record(await response.json().catch(() => undefined));
  const error = record(body.error);
  if (response.status === 401) return rejected('UNAUTHENTICATED');
  if (response.status === 403) return rejected('FORBIDDEN');
  if (response.status === 410) return rejected('CURSOR_GONE');
  if (response.status === 404) return rejected('NOT_FOUND');
  if (error.code === 'RATE_LIMITED' || error.code === 'UNAVAILABLE' || response.status === 429 || (!write && response.status >= 500)) {
    const ms = retryAfter(response, error);
    return ms === undefined ? unavailable : { kind: 'unavailable', retryAfterMs: ms };
  }
  if (response.status >= 500) {
    const ms = retryAfter(response, error);
    return ms === undefined ? unknown : { kind: 'unknown', retryAfterMs: ms };
  }
  const code = string(error.code) ?? `HTTP_${response.status}`;
  return { kind: 'rejected', code, ...(isCounter(error.currentVersion) && { currentVersion: error.currentVersion }) };
}

function parseFrame(event: string, id: string, data: string): StreamFrame<HostDelta> | undefined {
  if (event === 'reset-required') return { kind: 'reset-required' };
  if (event !== 'change') return;
  const [streamEpoch, seq, extra] = id.split(':');
  const { kind, objectId, scopeId, version, data: value, seq: changeSeq } = record(JSON.parse(data));
  if (!streamEpoch || !isCounter(seq) || extra !== undefined || seq !== changeSeq ||
      typeof kind !== 'string' || typeof objectId !== 'string' || !object(value)) throw new Error('Invalid Host change');
  return { kind: 'change', cursor: { streamEpoch, seq }, change: { seq, kind, objectId, data: value,
    ...(typeof scopeId === 'string' && { scopeId }), ...(isCounter(version) && { version }),
  } };
}

async function* readEvents(body: ReadableStream<Uint8Array>, limit: number): AsyncGenerator<StreamFrame<HostDelta>> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const encoder = new TextEncoder();
  let buffer = '';
  let event = '';
  let id = '';
  let data: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value, { stream: true });
      let start = 0;
      for (const ending of buffer.matchAll(/\r\n|\n|\r(?!$)/g)) {
        const line = buffer.slice(start, ending.index);
        start = ending.index + ending[0].length;
        bytes += encoder.encode(line).byteLength + ending[0].length;
        if (bytes > limit) { yield { kind: 'too-large' }; return; }
        if (line === '') {
          if (data.length || event === 'reset-required') {
            const parsed = parseFrame(event, id, data.join('\n'));
            if (parsed) yield parsed;
          }
          event = '';
          data = [];
          bytes = 0;
          continue;
        }
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        else if (field === 'id' && !value.includes('\0')) id = value;
        else if (field === 'data') data.push(value);
      }
      buffer = buffer.slice(start);
      if (buffer.length + bytes > limit || encoder.encode(buffer).byteLength + bytes > limit) {
        yield { kind: 'too-large' };
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function createHttpTransport(options: HttpOptions): ClientPort<HostWorkbench, HostPage, HostDelta> {
  const base = new URL(options.baseUrl);
  if (!/^https?:$/.test(base.protocol) || base.username || base.password) throw new TypeError('Expected an HTTP(S) Host URL');
  const fetcher = options.fetch ?? globalThis.fetch;
  const maxEventBytes = options.maxEventBytes ?? 1024 * 1024;
  if (!Number.isSafeInteger(maxEventBytes) || maxEventBytes < 1) throw new RangeError('Invalid SSE event limit');

  async function request(scope: ClientScope, path: string, signal: AbortSignal, method = 'GET', payload?: unknown,
    epoch?: string, sse = false) {
    if (!segment(scope.workspaceId)) throw new TypeError('Invalid Host workspace ID');
    const headers = new Headers(await options.headers?.(scope, signal));
    headers.set('Accept', sse ? 'text/event-stream' : 'application/json');
    if (sse) headers.delete('Last-Event-ID');
    if (method !== 'GET') {
      headers.set('Content-Type', 'application/json');
      headers.delete('X-Workspace-Epoch');
      if (epoch) headers.set('X-Workspace-Epoch', epoch);
    }
    return fetcher(new URL(`/api/v1/workspaces/${enc(scope.workspaceId)}${path}`, base), {
      method, headers, signal, credentials: 'same-origin', redirect: 'error',
      ...(payload !== undefined && { body: JSON.stringify(payload) }),
    });
  }

  async function json<T>(scope: ClientScope, path: string, signal: AbortSignal, map: (value: unknown, epoch: string) => T,
    method?: string, body?: unknown, epoch?: string): Promise<ServerResult<T>> {
    const write = method !== undefined;
    try {
      const response = await request(scope, path, signal, method, body, epoch);
      if (!response.ok) return failure(response, write);
      const currentEpoch = response.headers.get('X-Workspace-Epoch');
      if (!currentEpoch) { await response.body?.cancel(); return write ? unknown : unavailable; }
      return ok(map(await response.json(), currentEpoch));
    } catch { return write ? unknown : unavailable; }
  }

  return {
    workbench: (scope, signal) => json(scope, `/workbench?viewId=${enc(scope.viewId)}`, signal, workbench),
    query(scope, query, signal, floor) {
      if (query.objectKey !== undefined && query.objectKey !== queryObjectKey(query)) return Promise.resolve(rejected('BAD_QUERY'));
      const path = address(query);
      return path ? json(scope, path, signal, (value, epoch) => page(value, epoch, floor, query))
        : Promise.resolve(rejected('BAD_QUERY'));
    },
    inputStatus: (scope, id, signal) => segment(id) ? json(scope, `/inputs/${enc(id)}`, signal, inputReceipt)
      : Promise.resolve(rejected('BAD_REQUEST')),
    submitInput: (pending, signal) => json(pending.scope, '/inputs', signal, inputReceipt, 'POST',
      { ...pending.input, target: pending.input.target ?? null, viewId: pending.scope.viewId,
        focus: { scopeId: pending.focus.scopeId, focusSeq: pending.focus.focusSeq } }, pending.streamEpoch),
    command: (pending, signal) => json(pending.scope, '/commands', signal, commandReceipt, 'POST', pending.command, pending.streamEpoch),
    reportFocus: (scope, value, signal, epoch) => segment(scope.viewId)
      ? json(scope, `/views/${enc(scope.viewId)}`, signal, focus, 'PUT', { focusScopeId: value.scopeId, focusSeq: value.focusSeq }, epoch)
      : Promise.resolve(rejected('BAD_REQUEST')),
    async *openChanges(scope, after, signal) {
      const path = `/changes?after=${enc(`${after.streamEpoch}:${after.seq}`)}`;
      let response: Response | undefined;
      try {
        response = await request(scope, path, signal, 'GET', undefined, undefined, true);
        const retryAfterMs = retryAfter(response);
        if (response.status === 410) { await response.body?.cancel(); yield { kind: 'reset-required' }; return; }
        if (response.status === 401 || response.status === 403) {
          await response.body?.cancel();
          yield { kind: 'closed', reason: response.status === 401 ? 'unauthenticated' : 'forbidden' };
          return;
        }
        if (!response.ok || !response.body || response.headers.get('Content-Type')?.split(';')[0] !== 'text/event-stream') {
          await response.body?.cancel();
          yield { kind: 'closed', reason: 'unavailable', ...(retryAfterMs !== undefined && { retryAfterMs }) };
          return;
        }
        yield { kind: 'opened' };
        yield* readEvents(response.body, maxEventBytes);
      } catch {
        if (!signal.aborted) yield { kind: 'closed', reason: 'unavailable' };
      } finally {
        await response?.body?.cancel().catch(() => undefined);
      }
    },
    async download(scope, versionId, sink, signal) {
      if (!segment(versionId)) return rejected('BAD_REQUEST');
      try {
        const response = await request(scope, `/artifact-versions/${enc(versionId)}/content`, signal);
        if (!response.ok) return failure(response, false);
        if (!response.body) return unavailable;
        await response.body.pipeTo(sink, { signal });
        return ok(undefined);
      } catch { return signal.aborted ? rejected('ABORTED') : unavailable; }
    },
    queryObjectKey, affectsQuery: affects,
    mergeQuery: merge,
  };
}
