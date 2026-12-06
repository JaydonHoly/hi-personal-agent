import { Mounts } from './mounts.js';
import { Outbox, memoryStore } from './outbox.js';
import { Reads, ReadSlots } from './reads.js';
import type { Change, ClientLimits, ClientNotice, ClientOptions, ClientScope, ClientStats, Command, Connection, Cursor,
  Focus, Input, MountScope, Pending, Query, ReadOptions, Renderer, ServerResult, UiPort } from './types.js';
import { delay, denied, immutable, isLater, record, rejected, retryDelay, sameAuthorization, sameView, size, unavailable } from './util.js';

export type * from './types.js';
export const defaultClientLimits: ClientLimits = Object.freeze({
  reads: 2, queuedReads: 32, cacheEntries: 256, cacheBytes: 16 * 1024 * 1024,
  pendingEntries: 64, pendingBytes: 1024 * 1024, changeEntries: 256, changeBytes: 1024 * 1024,
  batchEntries: 32, batchMs: 4, retries: 3,
});

type Session = {
  scope: ClientScope; focus: Focus; life: AbortController; view: AbortController; data: AbortController;
  cursor: Cursor | undefined; writeEpoch: string | undefined; lastEpoch: string | undefined;
  connection: AbortController | undefined; ready: Promise<void>;
  authorizationChanged?: boolean;
  focusRead?: AbortSignal;
};
type StreamEnd = { kind: 'disconnect'; retryAfterMs?: number } | { kind: 'reset' | 'overflow' | 'too-large' }
  | { kind: 'denied'; code: string };

export function createClient<Board, Page, Delta>(options: ClientOptions<Board, Page, Delta>) {
  const limits = { ...defaultClientLimits, ...options.limits };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < (key === 'retries' ? 0 : 1)) throw new RangeError(`Invalid Client SDK limit: ${key}`);
  }
  const transport = options.transport;
  const listeners = new Set<(notice: ClientNotice<Board, Delta, Page>) => void>();
  const downloads = new Map<AbortController, string>();
  let connection: Connection = 'IDLE';
  let current: Session | undefined;
  let queueEntries = 0;
  let queueBytes = 0;
  let peakBufferedChanges = 0;
  let peakBufferedChangeBytes = 0;
  let reconnects = 0;
  let overflows = 0;
  const slots = new ReadSlots(limits);
  const reads = new Reads(transport, slots, limits, () => current?.focus.scopeId ?? null);
  const controls = new Set(['turn.stop', 'task.pause', 'task.cancel', ...(options.controlCommands ?? [])]);
  const isControl = (request: Pending) => request.kind === 'command' && controls.has(request.command.type);
  const outbox = new Outbox(transport, options.pendingStore ?? memoryStore(limits, isControl), limits, isControl, emit,
    code => emit({ kind: 'sync-error', code }));
  const mounts = new Mounts(options.mountCommands, mountCurrent,
    (port, scope, signal) => slots.run('visible', signal, () => port.resolve(scope, signal)),
    (request, signal) => query(request, { signal }), command);

  function emit(notice: ClientNotice<Board, Delta, Page>) {
    for (const listener of listeners) {
      try { listener(notice); } catch { /* A consumer cannot interrupt a committed batch. */ }
    }
  }

  function state(next: Connection) {
    if (connection === next) return;
    connection = next;
    emit({ kind: 'connection', state: next });
  }

  function invalidate(session: Session, code: string) {
    session.cursor = undefined;
    if (code !== 'CHANGE_TOO_LARGE') session.writeEpoch = undefined;
    session.data.abort();
    session.data = new AbortController();
    reads.reset();
    mounts.close();
    emit({ kind: 'invalidated', code });
  }

  function pause(session: Session, code: string) {
    if (current !== session || session.life.signal.aborted) return;
    if (code === 'AUTHORIZATION_CHANGED') session.authorizationChanged = true;
    session.life.abort();
    session.view.abort();
    invalidate(session, code);
    if (current !== session) return;
    state('PAUSED');
    emit({ kind: 'sync-error', code });
  }

  function open(scope: ClientScope, focus: Focus): Promise<void> {
    if (current?.authorizationChanged && sameAuthorization(current.scope, scope)) return Promise.resolve();
    if (current && !current.life.signal.aborted && sameView(current.scope, scope)) {
      setFocus(focus);
      return current.ready;
    }
    return begin(scope, focus);
  }

  function begin(scope: ClientScope, focus: Focus): Promise<void> {
    const lastEpoch = current && sameAuthorization(current.scope, scope) ? current.lastEpoch : undefined;
    release();
    const session: Session = { scope: immutable(scope), focus: immutable(focus), life: new AbortController(),
      view: new AbortController(), data: new AbortController(), cursor: undefined, writeEpoch: undefined,
      lastEpoch, connection: undefined, ready: Promise.resolve() };
    current = session;
    void outbox.attach({ scope: session.scope, signal: session.life.signal, epoch: () => session.writeEpoch,
      pause: code => pause(session, code) });
    return reconnect(session, false);
  }

  function reconnect(session: Session, invalidateFirst: boolean): Promise<void> {
    session.connection?.abort();
    const controller = new AbortController();
    const signal = AbortSignal.any([session.life.signal, controller.signal]);
    session.connection = controller;
    if (invalidateFirst) invalidate(session, 'RESTORE');
    let ready!: () => void;
    session.ready = new Promise(resolve => { ready = resolve; });
    void synchronize(session, signal, ready).catch(() => {
      if (!signal.aborted) {
        state('PAUSED');
        emit({ kind: 'sync-error', code: 'SYNC_FAILED' });
      }
    }).finally(ready);
    return session.ready;
  }

  async function synchronize(session: Session, signal: AbortSignal, ready: () => void) {
    let failures = 0;
    let resets = 0;
    let oversized = 0;
    let oversizedAfter: Cursor | undefined;
    while (!signal.aborted) {
      if (!session.cursor) {
        state('RESTORING');
        const snapshot = await slots.run('bootstrap', signal, () => transport.workbench(session.scope, signal));
        if (signal.aborted) return;
        if (snapshot.kind !== 'ok') {
          ready();
          if (snapshot.kind === 'rejected') {
            if (denied(snapshot.code)) { pause(session, snapshot.code); return; }
            state('PAUSED');
            emit({ kind: 'sync-error', code: snapshot.code });
            return;
          }
          if (failures++ >= limits.retries) break;
          state('BACKOFF');
          await delay(retryDelay(failures - 1, snapshot.kind === 'unavailable' ? snapshot.retryAfterMs : undefined), signal);
          continue;
        }
        const { value } = snapshot;
        session.cursor = Object.freeze({ streamEpoch: value.streamEpoch, seq: value.asOfSeq });
        session.writeEpoch = value.streamEpoch;
        session.lastEpoch = value.streamEpoch;
        emit({ kind: 'workbench', snapshot: value });
        if (signal.aborted) return;
        outbox.resume();
        outbox.recover(session.cursor);
        outbox.focus(session.focus);
        readFocus(session);
        ready();
      }
      const after = session.cursor;
      if (!after || signal.aborted) return;
      state('CATCHING_UP');
      const end = await consume(session, after, signal);
      if (signal.aborted) return;
      if (end.kind === 'denied') { pause(session, end.code); return; }
      if (end.kind === 'too-large') {
        if (!oversizedAfter || after.streamEpoch !== oversizedAfter.streamEpoch || isLater(after.seq, oversizedAfter.seq)) oversized = 0;
        oversizedAfter = after;
        if (oversized++ >= Math.max(1, limits.retries)) {
          state('PAUSED');
          emit({ kind: 'sync-error', code: 'CHANGE_TOO_LARGE' });
          return;
        }
        reconnects++;
        invalidate(session, 'CHANGE_TOO_LARGE');
        if (oversized > 1) await delay(retryDelay(oversized - 2), signal);
        continue;
      }
      const progressed = session.cursor && isLater(session.cursor.seq, after.seq);
      if (progressed) { failures = 0; resets = 0; oversized = 0; }
      reconnects++;
      if (end.kind === 'reset' || (end.kind === 'overflow' && !progressed)) {
        invalidate(session, end.kind === 'reset' ? 'RESET_REQUIRED' : 'CHANGE_OVERFLOW');
        if (resets++ >= limits.retries) break;
        if (resets === 1) continue;
      } else if (failures++ >= limits.retries) {
        if (resets++ >= limits.retries || failures > limits.retries + 1) break;
        invalidate(session, 'CHANGE_UNAVAILABLE');
      }
      state('BACKOFF');
      await delay(retryDelay(Math.max(failures, resets) - 1, end.kind === 'disconnect' ? end.retryAfterMs : undefined), signal);
    }
    if (!signal.aborted) {
      state('PAUSED');
      emit({ kind: 'sync-error', code: 'RETRY_BUDGET' });
    }
  }

  async function consume(session: Session, after: Cursor, outer: AbortSignal): Promise<StreamEnd> {
    const controller = new AbortController();
    const signal = AbortSignal.any([outer, controller.signal]);
    const queue: { change: Change<Delta>; cursor: Cursor; bytes: number }[] = [];
    let opened = false;
    let lastSeen = after.seq;
    let end: StreamEnd | undefined;
    let wake: (() => void) | undefined;
    const notify = () => { wake?.(); wake = undefined; };
    outer.addEventListener('abort', notify, { once: true });
    const finish = (result: StreamEnd) => {
      end = result;
      controller.abort();
      notify();
    };
    const account = (entries: number, bytes: number) => {
      queueEntries += entries;
      queueBytes += bytes;
      peakBufferedChanges = Math.max(peakBufferedChanges, queueEntries + reads.bufferedChanges);
      peakBufferedChangeBytes = Math.max(peakBufferedChangeBytes, queueBytes + reads.bufferedChangeBytes);
    };
    const produce = async () => {
      try {
        for await (const frame of transport.openChanges(session.scope, after, signal)) {
          if (signal.aborted) return;
          if (frame.kind === 'opened') { opened = true; notify(); continue; }
          if (frame.kind === 'reset-required') { finish({ kind: 'reset' }); return; }
          if (frame.kind === 'too-large') { finish({ kind: 'too-large' }); return; }
          if (frame.kind === 'closed') {
            finish(frame.reason === 'unavailable' ? { kind: 'disconnect', ...(frame.retryAfterMs !== undefined && { retryAfterMs: frame.retryAfterMs }) }
              : { kind: 'denied', code: frame.reason.toUpperCase() });
            return;
          }
          const { cursor, change } = frame;
          if (cursor.streamEpoch !== after.streamEpoch) { finish({ kind: 'reset' }); return; }
          if (cursor.seq !== change.seq) { finish({ kind: 'reset' }); return; }
          if (!isLater(cursor.seq, lastSeen)) continue;
          const bytes = size(frame);
          if (bytes > limits.changeBytes) { finish({ kind: 'too-large' }); return; }
          if (queue.length + reads.bufferedChanges + 1 > limits.changeEntries ||
              queueBytes + reads.bufferedChangeBytes + bytes > limits.changeBytes) reads.discardJournal();
          if (queue.length >= limits.changeEntries || queueBytes + bytes > limits.changeBytes) {
            overflows++;
            finish({ kind: 'overflow' });
            return;
          }
          lastSeen = cursor.seq;
          queue.push({ cursor, change, bytes });
          account(1, bytes);
          notify();
        }
      } catch { /* Transport closure is handled from the applied cursor. */ }
      if (!signal.aborted) finish({ kind: 'disconnect' });
    };

    void produce();
    try {
      while (!outer.aborted) {
        if (end?.kind === 'reset' || end?.kind === 'denied' || end?.kind === 'too-large') return end;
        if (end && !queue.length) return end;
        if (queue.length || opened) {
          await delay(0, outer);
          if (outer.aborted) break;
          if ((end as StreamEnd | undefined)?.kind === 'reset' || (end as StreamEnd | undefined)?.kind === 'denied') continue;
          const items: Change<Delta>[] = [];
          const invalidated: Query[] = [];
          const started = performance.now();
          let revoke = false;
          while (queue.length && items.length < limits.batchEntries && !outer.aborted) {
            const { cursor, change, bytes } = queue[0];
            const access = record(change.data);
            if (change.kind === 'access.changed' && (access.principalKey === undefined || access.principalKey === session.scope.principalKey)
                && typeof access.authorizationGeneration === 'string' && access.authorizationGeneration !== session.scope.authorizationGeneration) {
              return { kind: 'denied', code: 'AUTHORIZATION_CHANGED' };
            }
            if (change.kind === 'access.changed' && access.status === 'REVOKED') {
              mounts.close();
              revoke = true;
              break;
            }
            queue.shift();
            account(-1, -bytes);
            invalidated.push(...reads.apply(change, bytes));
            account(0, 0);
            mounts.observe(change);
            session.cursor = Object.freeze({ ...cursor });
            outbox.observe(change, cursor.streamEpoch);
            items.push(change);
            if (performance.now() - started >= limits.batchMs) break;
          }
          if (items.length && !outer.aborted) emit({ kind: 'changes', items, appliedThrough: session.cursor! });
          if (revoke) return { kind: 'reset' };
          for (const query of invalidated) {
            if (outer.aborted) break;
            const { objectKey } = query;
            emit({ kind: 'invalidated', code: 'OBJECT_UPDATED', query, ...(objectKey !== undefined && { objectKey }) });
          }
          if (!outer.aborted && items.length) readFocus(session, items);
          if (!queue.length && opened && !end && !outer.aborted) {
            opened = false;
            state('LIVE');
          }
        } else if (end) return end;
        else await new Promise<void>(resolve => { wake = resolve; });
      }
      return { kind: 'disconnect' };
    } finally {
      controller.abort();
      outer.removeEventListener('abort', notify);
      for (const { bytes } of queue) account(-1, -bytes);
    }
  }

  function setFocus(focus: Focus) {
    const session = current;
    if (!session || session.life.signal.aborted || !isLater(focus.focusSeq, session.focus.focusSeq)) return;
    session.view.abort();
    session.view = new AbortController();
    session.focus = immutable(focus);
    mounts.close();
    outbox.focus(session.focus);
    readFocus(session);
  }

  function readFocus(session: Session, changes?: readonly Change<Delta>[]) {
    if (!session.cursor || (session.focusRead && !session.focusRead.aborted)) return;
    const { focus } = session;
    const request = options.focusQuery ? options.focusQuery(focus) :
      focus.scopeId ? { key: 'scope', objectKey: focus.scopeId, args: { id: focus.scopeId } } : undefined;
    if (!request || (changes && !changes.some(change => reads.affects(request, change)))) return;
    const signal = AbortSignal.any([session.view.signal, session.data.signal]);
    session.focusRead = signal;
    void query(request, { signal }).then(result => {
      if (session.focusRead === signal) delete session.focusRead;
      if (!signal.aborted && current === session) emit({ kind: 'query', query: request, focus, result });
    });
  }

  function revoke(objectKey: string | undefined) {
    reads.revoke(objectKey);
    mounts.close(objectKey);
    for (const [controller, versionId] of downloads) {
      if (objectKey === undefined || objectKey === versionId) controller.abort();
    }
    emit({ kind: 'invalidated', code: 'FORBIDDEN', ...(objectKey === undefined ? {} : { objectKey }) });
  }

  async function query(request: Query, options: ReadOptions = {}) {
    const session = current;
    if (!session || session.life.signal.aborted) return unavailable;
    const dataSignal = session.data.signal;
    const signals = [session.life.signal, dataSignal];
    if (options.priority !== 'prefetch') signals.push(session.view.signal);
    if (options.signal) signals.push(options.signal);
    const signal = AbortSignal.any(signals);
    const result = await reads.query(session.scope, request, () => session.cursor, dataSignal, { ...options, signal });
    if (signal.aborted) return rejected('ABORTED');
    if (result.kind === 'rejected') {
      if (result.code === 'UNAUTHENTICATED') pause(session, result.code);
      else if (result.code === 'FORBIDDEN') revoke(reads.objectKey(request));
    }
    return result;
  }

  function enqueue(request: Pending) { return outbox.enqueue(request); }

  function send(input: Input) {
    const session = current;
    if (!session || session.life.signal.aborted) return Promise.resolve('REJECTED' as const);
    const epoch = session.lastEpoch;
    return enqueue({ kind: 'input', input, scope: session.scope, focus: session.focus, ...(epoch && { streamEpoch: epoch }) });
  }

  function command(command: Command) {
    const session = current;
    if (!session || session.life.signal.aborted) return Promise.resolve('REJECTED' as const);
    const epoch = session.lastEpoch;
    return enqueue({ kind: 'command', command, scope: session.scope, ...(epoch && { streamEpoch: epoch }) });
  }

  function mountCurrent(scope: MountScope) {
    return !!current?.cursor && !current.life.signal.aborted && sameView(current.scope, scope.client) &&
      current.focus.focusSeq === scope.focus.focusSeq && current.focus.scopeId === scope.focus.scopeId;
  }

  async function download(versionId: string, sink: WritableStream<Uint8Array>, options: ReadOptions = {}): Promise<ServerResult<void>> {
    const session = current;
    const download = transport.download;
    if (!download) return rejected('UNSUPPORTED_CAPABILITY');
    if (!session?.cursor || session.life.signal.aborted) return unavailable;
    const controller = new AbortController();
    const signals = [session.life.signal, session.data.signal, session.view.signal, controller.signal];
    if (options.signal) signals.push(options.signal);
    const signal = AbortSignal.any(signals);
    downloads.set(controller, versionId);
    try {
      const result = await slots.run(options.priority ?? 'visible', signal, () => download.call(transport, session.scope, versionId, sink, signal), true);
      if (signal.aborted) return rejected('ABORTED');
      if (result.kind === 'rejected' && result.code === 'UNAUTHENTICATED') pause(session, result.code);
      if (result.kind === 'rejected' && result.code === 'FORBIDDEN') revoke(versionId);
      return result;
    } finally {
      downloads.delete(controller);
    }
  }

  function release() {
    if (!current) return;
    const old = current;
    current = undefined;
    old.life.abort();
    old.view.abort();
    old.data.abort();
    reads.reset();
    mounts.close();
    emit({ kind: 'invalidated', code: 'SCOPE_CLOSED' });
  }

  return {
    open, setFocus, send, command, query, download,
    subscribe(listener: (notice: ClientNotice<Board, Delta, Page>) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    mount(scope: MountScope, port: UiPort, renderer: Renderer, signal?: AbortSignal) {
      return mounts.mount(scope, port, renderer, signal);
    },
    restore() {
      const session = current;
      if (!session) return Promise.resolve();
      if (session.life.signal.aborted) return Promise.resolve();
      const ready = reconnect(session, true);
      outbox.resume(true);
      return ready;
    },
    close() { release(); state('IDLE'); },
    stats(): ClientStats {
      return { activeReads: slots.activeReads, queuedReads: slots.queuedReads,
        cacheEntries: reads.cacheEntries, cacheBytes: reads.cacheBytes,
        pendingEntries: outbox.pendingEntries, pendingBytes: outbox.pendingBytes,
        bufferedChanges: queueEntries + reads.bufferedChanges, bufferedChangeBytes: queueBytes + reads.bufferedChangeBytes,
        peakReads: slots.peakReads, peakQueuedReads: slots.peakQueuedReads,
        peakCacheEntries: reads.peakCacheEntries, peakCacheBytes: reads.peakCacheBytes,
        peakBufferedChanges, peakBufferedChangeBytes, reconnects, overflows };
    },
  };
}

/** Merge overlapping pages in traversal order. The first occurrence supplies the record. */
export function mergePageItems<T>(pages: readonly (readonly T[])[], identity: (item: T) => string): T[] {
  const items = new Map<string, T>();
  for (const page of pages) for (const item of page) {
    const key = identity(item);
    if (!items.has(key)) items.set(key, item);
  }
  return [...items.values()];
}
