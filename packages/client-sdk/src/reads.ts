import type { Change, ClientLimits, ClientPort, ClientScope, Cursor, Query, ReadOptions, ServerResult, Snapshot } from './types.js';
import { attempt, canonical, delay, immutable, isLater, ok, rejected, retryDelay, size, unavailable } from './util.js';

type ReadPriority = 'bootstrap' | 'visible' | 'prefetch';
type ReadJob = { priority: ReadPriority; large: boolean; start(): void; cancel(): void };

export class ReadSlots {
  private readonly waiting: ReadJob[] = [];
  private active = 0;
  private prefetch = 0;
  private large = 0;
  peakReads = 0;
  peakQueuedReads = 0;

  constructor(private readonly limits: ClientLimits) {}
  get activeReads() { return this.active; }
  get queuedReads() { return this.waiting.length; }

  run<T>(priority: ReadPriority, signal: AbortSignal, work: () => Promise<ServerResult<T>>,
    large = false, queued?: (promote: () => void) => void): Promise<ServerResult<T>> {
    if (signal.aborted) return Promise.resolve(rejected('ABORTED'));
    return new Promise(resolve => {
      const cancel = () => {
        const position = this.waiting.indexOf(job);
        if (position >= 0) this.waiting.splice(position, 1);
        signal.removeEventListener('abort', cancel);
        resolve(signal.aborted ? rejected('ABORTED') : unavailable);
      };
      const job: ReadJob = { priority, large, cancel, start: () => {
        const isPrefetch = job.priority === 'prefetch';
        this.active++;
        if (isPrefetch) this.prefetch++;
        if (large) this.large++;
        this.peakReads = Math.max(this.peakReads, this.active);
        void attempt(work).then(resolve).finally(() => {
          signal.removeEventListener('abort', cancel);
          this.active--;
          if (isPrefetch) this.prefetch--;
          if (large) this.large--;
          this.drain();
        });
      } };
      signal.addEventListener('abort', cancel, { once: true });
      if (!this.waiting.length && this.canStart(job)) { job.start(); return; }
      if (this.waiting.length >= this.limits.queuedReads) {
        const replace = [...this.waiting].reverse().find(item => item.priority === 'prefetch' && priority !== 'prefetch')
          ?? (priority === 'bootstrap' ? this.waiting.at(-1) : undefined);
        if (!replace) { cancel(); return; }
        replace.cancel();
      }
      this.waiting.push(job);
      this.drain();
      this.peakQueuedReads = Math.max(this.peakQueuedReads, this.waiting.length);
      queued?.(() => { job.priority = 'visible'; this.drain(); });
    });
  }

  private canStart(job: ReadJob) {
    return this.active < this.limits.reads && (!job.large || !this.large)
      && (job.priority !== 'prefetch' || (!this.prefetch && this.active < Math.max(1, this.limits.reads - 1)));
  }

  private drain() {
    for (const priority of ['bootstrap', 'visible', 'prefetch'] as const) {
      let index: number;
      while ((index = this.waiting.findIndex(job => job.priority === priority && this.canStart(job))) >= 0) {
        this.waiting.splice(index, 1)[0].start();
      }
    }
  }
}

type Buffered<Delta> = { change: Change<Delta>; bytes: number };
type Capture = { query: Query; floor: Cursor; overflow: boolean };
type Shared<Page> = {
  query: Query; controller: AbortController; promise: Promise<ServerResult<Snapshot<Page>>>;
  waiters: number; promote?: () => void;
};
type Cached<Page> = { request: Query; snapshot: Snapshot<Page>; bytes: number };

export class Reads<Board, Page, Delta> {
  private readonly cache = new Map<string, Cached<Page>>();
  private readonly shared = new Map<string, Shared<Page>>();
  private readonly captures = new Set<Capture>();
  private readonly journal: Buffered<Delta>[] = [];
  private journalBytes = 0;
  private bytes = 0;
  peakCacheEntries = 0;
  peakCacheBytes = 0;

  constructor(private readonly transport: ClientPort<Board, Page, Delta>, private readonly slots: ReadSlots,
    private readonly limits: ClientLimits, private readonly currentObject: () => string | null) {}

  get cacheEntries() { return this.cache.size; }
  get cacheBytes() { return this.bytes; }
  get bufferedChanges() { return this.journal.length; }
  get bufferedChangeBytes() { return this.journalBytes; }

  reset() {
    this.cache.clear();
    this.bytes = 0;
    for (const job of this.shared.values()) job.controller.abort();
    this.shared.clear();
    this.discardJournal();
  }

  affects(query: Query, change: Change<Delta>, snapshot?: Snapshot<Page>) {
    return this.transport.affectsQuery?.(query, change, snapshot) ??
      (!query.objectKey || query.objectKey === change.objectId || query.objectKey === change.scopeId);
  }

  objectKey(query: Query) {
    return this.transport.queryObjectKey ? this.transport.queryObjectKey(query) : query.objectKey;
  }

  revoke(objectKey: string | undefined) {
    for (const [key, entry] of this.cache) {
      if (objectKey === undefined || objectKey === entry.request.objectKey) this.evict(key);
    }
    for (const [key, job] of this.shared) {
      if (objectKey === undefined || objectKey === job.query.objectKey) {
        this.shared.delete(key);
        job.controller.abort();
      }
    }
  }

  discardJournal() {
    for (const capture of this.captures) {
      if (this.journal.some(({ change }) => isLater(change.seq, capture.floor.seq) && this.affects(capture.query, change))) {
        capture.overflow = true;
      }
    }
    this.journal.length = 0;
    this.journalBytes = 0;
  }

  apply(change: Change<Delta>, bytes: number) {
    const invalidated: Query[] = [];
    for (const [key, entry] of [...this.cache]) {
      if (!isLater(change.seq, entry.snapshot.asOfSeq) || !this.affects(entry.request, change, entry.snapshot)) continue;
      const merged = this.transport.mergeQuery?.(entry.request, entry.snapshot, [change]);
      this.evict(key);
      if (merged) this.retain(key, entry.request, merged);
      else invalidated.push(entry.request);
    }
    if ([...this.captures].some(capture => !capture.overflow && this.affects(capture.query, change))) {
      this.journal.push({ change, bytes });
      this.journalBytes += bytes;
    }
    return invalidated;
  }

  private prune() {
    for (let index = this.journal.length - 1; index >= 0; index--) {
      const { change, bytes } = this.journal[index];
      if ([...this.captures].some(capture => !capture.overflow && isLater(change.seq, capture.floor.seq)
          && this.affects(capture.query, change))) continue;
      this.journal.splice(index, 1);
      this.journalBytes -= bytes;
    }
  }

  query(scope: ClientScope, request: Query, cursor: () => Cursor | undefined, signal: AbortSignal,
    options: ReadOptions): Promise<ServerResult<Snapshot<Page>>> {
    if (signal.aborted || options.signal?.aborted) return Promise.resolve(rejected('ABORTED'));
    const start = cursor();
    if (!start) return Promise.resolve(unavailable);
    let query: Query;
    try {
      if (request.limit !== undefined && (!Number.isInteger(request.limit) || request.limit < 1)) return Promise.resolve(rejected('BAD_REQUEST'));
      const objectKey = this.objectKey(request);
      if (request.objectKey !== undefined && request.objectKey !== objectKey) return Promise.resolve(rejected('BAD_QUERY'));
      query = immutable({ ...request, ...(objectKey !== undefined && { objectKey }), limit: Math.min(request.limit ?? 30, 100) });
    } catch { return Promise.resolve(rejected('BAD_REQUEST')); }
    const key = canonical([scope, start.streamEpoch, query]);
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return Promise.resolve(ok(cached.snapshot));
    }
    let shared = this.shared.get(key);
    if (!shared) {
      const controller = new AbortController();
      const combined = AbortSignal.any([signal, controller.signal]);
      const job: Shared<Page> = { query, controller, waiters: 0, promise: Promise.resolve(unavailable) };
      job.promise = this.slots.run(options.priority ?? 'visible', combined,
        () => this.load(key, scope, query, cursor, start.streamEpoch, combined), false, promote => { job.promote = promote; })
        .finally(() => { if (this.shared.get(key) === job) this.shared.delete(key); });
      this.shared.set(key, job);
      shared = job;
    } else if (options.priority !== 'prefetch') shared.promote?.();
    return this.join(key, shared, options.signal);
  }

  private join(key: string, job: Shared<Page>, signal?: AbortSignal): Promise<ServerResult<Snapshot<Page>>> {
    job.waiters++;
    return new Promise(resolve => {
      const finish = (result: ServerResult<Snapshot<Page>>) => {
        signal?.removeEventListener('abort', abort);
        job.waiters--;
        resolve(result);
      };
      const abort = () => {
        finish(rejected('ABORTED'));
        if (job.waiters === 0) {
          if (this.shared.get(key) === job) this.shared.delete(key);
          job.controller.abort();
        }
      };
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      void job.promise.then(result => { if (!signal?.aborted) finish(result); });
    });
  }

  private async load(key: string, scope: ClientScope, query: Query, cursor: () => Cursor | undefined,
    epoch: string, signal: AbortSignal): Promise<ServerResult<Snapshot<Page>>> {
    for (let tries = 0; tries <= this.limits.retries && !signal.aborted; tries++) {
      const floor = cursor();
      if (!floor || floor.streamEpoch !== epoch) return rejected('STALE_SNAPSHOT');
      const capture = { query, floor, overflow: false };
      this.captures.add(capture);
      try {
        const result = await this.transport.query(scope, query, signal, floor);
        if (signal.aborted) return rejected('ABORTED');
        if (result.kind === 'unavailable' && tries < this.limits.retries) {
          this.captures.delete(capture);
          this.prune();
          await delay(retryDelay(tries, result.retryAfterMs), signal);
          continue;
        }
        if (result.kind !== 'ok') return result;
        const { value } = result;
        if (value.streamEpoch !== epoch) return rejected('STALE_EPOCH');
        if (capture.overflow || isLater(floor.seq, value.asOfSeq)) continue;
        const newer = this.journal.map(entry => entry.change)
          .filter(change => isLater(change.seq, value.asOfSeq) && this.affects(query, change, value));
        const snapshot = newer.length ? this.transport.mergeQuery?.(query, value, newer) : value;
        if (!snapshot) continue;
        this.retain(key, query, snapshot);
        return ok(snapshot);
      } finally {
        this.captures.delete(capture);
        this.prune();
      }
    }
    return rejected(signal.aborted ? 'ABORTED' : 'STALE_SNAPSHOT');
  }

  private evict(key: string) {
    this.bytes -= this.cache.get(key)!.bytes;
    this.cache.delete(key);
  }

  private retain(key: string, query: Query, snapshot: Snapshot<Page>) {
    const bytes = size(snapshot) + size(key);
    if (bytes > this.limits.cacheBytes) return;
    while (this.cache.size >= this.limits.cacheEntries || this.bytes + bytes > this.limits.cacheBytes) {
      const visible = this.currentObject();
      const eviction = [...this.cache].find(([, entry]) => entry.request.objectKey !== visible)?.[0]
        ?? this.cache.keys().next().value!;
      this.evict(eviction);
    }
    this.cache.set(key, { request: query, snapshot, bytes });
    this.bytes += bytes;
    this.peakCacheEntries = Math.max(this.peakCacheEntries, this.cache.size);
    this.peakCacheBytes = Math.max(this.peakCacheBytes, this.bytes);
  }
}
