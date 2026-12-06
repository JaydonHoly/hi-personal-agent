import type { Change, ClientLimits, ClientPort, ClientScope, CommandReceipt, Cursor, Focus, InputReceipt, Pending, PendingStore,
  ServerResult, Submission } from './types.js';
import { attempt, delay, denied, immutable, isCounter, partition, payload, pendingId, pendingKey, record,
  retryDelay, sameAuthorization, size } from './util.js';

type Receipt = InputReceipt | CommandReceipt;
type SubmissionNotice = { kind: 'submission'; request: Pending; state: Submission; code?: string; receipt?: Receipt };
type Context = {
  scope: ClientScope; signal: AbortSignal; epoch: () => string | undefined; pause: (code: string) => void;
};
type InputEvidence = Omit<InputReceipt, 'receivedSeq'>;
type Entry = {
  request: Pending; bytes: number; persisted: Promise<void>; state: Submission;
  eligible: boolean; running: boolean; proof?: InputEvidence; terminal?: boolean; removing?: boolean;
  statusOnly?: boolean; recheck?: boolean;
  network?: AbortController | undefined;
  done?: { promise: Promise<Submission>; resolve: (state: Submission) => void } | undefined;
};
const pendingSize = ({ streamEpoch: _streamEpoch, ...payload }: Pending) => size(payload);
type Admission = (request: Pending) => boolean;
type PendingSize = { request: Pending; bytes: number };
type FocusWrite = { value: Focus; retries: number };

function canAdd(items: readonly PendingSize[], next: PendingSize, limits: ClientLimits, isControl: Admission) {
  if (items.length >= limits.pendingEntries || items.reduce((total, item) => total + item.bytes, next.bytes) > limits.pendingBytes) return false;
  if (isControl(next.request)) return true;
  const ordinary = items.filter(item => !isControl(item.request));
  const reservedBytes = Math.min(16 * 1024, Math.floor(limits.pendingBytes / 8));
  return ordinary.length < limits.pendingEntries - 1 &&
    ordinary.reduce((total, item) => total + item.bytes, next.bytes) <= limits.pendingBytes - reservedBytes;
}

export function memoryStore(limits: ClientLimits, isControl: Admission): PendingStore {
  const items = new Map<string, PendingSize>();
  return {
    async load(scope) {
      return [...items.values()].filter(item => partition(item.request.scope) === partition(scope)).map(item => item.request);
    },
    async put(request) {
      const key = pendingKey(request);
      const others = [...items].filter(([id]) => id !== key).map(([, item]) => item);
      const next = { request, bytes: pendingSize(request) };
      if (!canAdd(others, next, limits, isControl)) {
        throw new Error('Pending capacity');
      }
      items.set(key, next);
    },
    async remove(request) { items.delete(pendingKey(request)); },
  };
}

export class Outbox<Board, Page, Delta> {
  private readonly entries = new Map<string, Entry>();
  private readonly finished = new Map<string, { request: Pending; state: Submission }>();
  private finishedBytes = 0;
  private bytes = 0;
  private context: Context | undefined;
  private normal = false;
  private urgent = false;
  private desiredFocus: Focus | undefined;
  private nextFocus: FocusWrite | undefined;
  private renewal: AbortController | undefined;
  private readonly reserved = new Set<string>();
  private hydrated = false;
  private lastRecovery: Cursor | undefined;
  private loading: Promise<void> = Promise.resolve();

  constructor(private readonly transport: ClientPort<Board, Page, Delta>, private readonly store: PendingStore,
    private readonly limits: ClientLimits, private readonly isControl: Admission,
    private readonly notify: (notice: SubmissionNotice) => void, private readonly fault: (code: string) => void) {}

  get pendingEntries() { return this.entries.size; }
  get pendingBytes() { return this.bytes; }

  attach(context: Context) {
    this.context = context;
    this.hydrated = false;
    this.lastRecovery = undefined;
    this.desiredFocus = undefined;
    this.nextFocus = undefined;
    this.reserved.clear();
    const { signal, scope } = context;
    for (const [key, entry] of this.entries) {
      if (!sameAuthorization(entry.request.scope, scope)) {
        if (!entry.running) this.forget(key, entry);
      } else if (!entry.terminal) {
        entry.eligible = true;
        delete entry.statusOnly;
        delete entry.recheck;
      }
    }
    for (const [key, entry] of this.finished) {
      if (sameAuthorization(entry.request.scope, scope)) continue;
      this.finished.delete(key);
      this.finishedBytes -= pendingSize(entry.request);
    }
    this.loading = this.load(context);
    signal.addEventListener('abort', () => {
      this.renewal?.abort();
      for (const entry of this.entries.values()) {
        if (entry.state === 'SENDING') entry.state = 'VERIFYING';
        entry.done?.resolve(entry.proof ? 'CONFIRMED' : entry.state);
        entry.done = undefined;
      }
    }, { once: true });
    return this.loading;
  }

  private async load(context: Context) {
    try {
      for (const stored of await this.store.load(context.scope)) {
        if (context !== this.context || context.signal.aborted) return;
        const key = pendingKey(stored);
        if (partition(stored.scope) !== partition(context.scope)) continue;
        if (!sameAuthorization(stored.scope, context.scope)) { this.reserved.add(key); continue; }
        if (this.entries.has(key) || this.finished.has(key)) continue;
        const request = immutable(stored);
        const bytes = pendingSize(request);
        if (!this.canAdd(request, bytes)) {
          this.reserved.add(key);
          this.fault('PENDING_CAPACITY');
          continue;
        }
        const state = request.streamEpoch ? 'VERIFYING' : 'QUEUED';
        this.entries.set(key, { request, bytes, state, persisted: Promise.resolve(), eligible: true, running: false });
        this.bytes += bytes;
        this.notify({ kind: 'submission', request, state });
      }
      if (context === this.context && !context.signal.aborted) {
        this.hydrated = true;
        this.pump();
      }
    } catch {
      if (context === this.context && !context.signal.aborted) this.fault('PENDING_STORE_UNAVAILABLE');
    }
  }

  async enqueue(pending: Pending): Promise<Submission> {
    const context = this.context;
    if (!context || context.signal.aborted) return 'REJECTED';
    let request: Pending;
    try { request = immutable(pending); }
    catch { this.notify({ kind: 'submission', request: pending, state: 'REJECTED', code: 'BAD_REQUEST' }); return 'REJECTED'; }
    const key = pendingKey(request);
    // Hydrate before accepting a reused identity so a stale draft cannot replace its stored anchor.
    await this.loading;
    if (context.signal.aborted) return 'REJECTED';
    if (!this.hydrated) return this.reject(request, 'PENDING_STORE_UNAVAILABLE');
    if (this.reserved.has(key)) return this.reject(request, 'PENDING_AUTHORIZATION_CHANGED');
    const pendingEntry = this.entries.get(key);
    const previous = pendingEntry ?? this.finished.get(key);
    if (previous) {
      if (payload(previous.request) !== payload(request)) return this.reject(request, 'IDEMPOTENCY_CONFLICT');
      return pendingEntry?.done?.promise ?? previous.state;
    }
    const bytes = pendingSize(request);
    if (!this.canAdd(request, bytes)) return this.reject(request, 'PENDING_CAPACITY');
    let resolve!: (state: Submission) => void;
    const promise = new Promise<Submission>(complete => { resolve = complete; });
    const persisted = Promise.resolve().then(() => this.store.put(request));
    const entry: Entry = { request, bytes, persisted, state: 'QUEUED', eligible: true, running: false,
      done: { promise, resolve } };
    this.entries.set(key, entry);
    this.bytes += bytes;
    try { await persisted; }
    catch {
      this.forget(key, entry);
      entry.done?.resolve('REJECTED');
      if (!context.signal.aborted) this.reject(request, 'PENDING_STORE_UNAVAILABLE');
      return 'REJECTED';
    }
    if (context.signal.aborted) return entry.proof ? 'CONFIRMED' : entry.state;
    if (entry.state === 'QUEUED') this.notify({ kind: 'submission', request, state: 'QUEUED' });
    this.pump();
    return context.epoch() ? promise : entry.state;
  }

  private reject(request: Pending, code: string): Submission {
    this.notify({ kind: 'submission', request, state: 'REJECTED', code });
    return 'REJECTED';
  }

  private canAdd(request: Pending, bytes: number) {
    return canAdd([...this.entries.values()], { request, bytes }, this.limits, this.isControl);
  }

  focus(focus: Focus) {
    this.renewal?.abort();
    this.desiredFocus = focus;
    this.nextFocus = { value: focus, retries: 0 };
    this.pump();
  }

  resume(explicit = false) {
    if (explicit) {
      if (this.context && !this.hydrated) this.loading = this.load(this.context);
      for (const entry of this.entries.values()) {
        if (entry.state === 'NEEDS_REVIEW') continue;
        if (entry.terminal && this.context) void this.remove(this.context, entry);
        else { entry.eligible = true; delete entry.statusOnly; }
      }
    }
    this.pump();
  }

  recover(cursor: Cursor) {
    const previous = this.lastRecovery;
    this.lastRecovery = cursor;
    const context = this.context;
    if (!context || context.signal.aborted ||
        (previous?.streamEpoch === cursor.streamEpoch && previous.seq === cursor.seq)) return;
    for (const entry of this.entries.values()) {
      if (entry.request.kind !== 'input' || entry.terminal ||
          (entry.state !== 'VERIFYING' && entry.state !== 'SENDING' && !entry.proof) ||
          !sameAuthorization(entry.request.scope, context.scope)) continue;
      if (entry.eligible) { entry.recheck = true; continue; }
      entry.statusOnly = true;
      entry.eligible = true;
    }
    this.pump();
  }

  observe(change: Change<Delta>, epoch: string) {
    const context = this.context;
    if (change.kind !== 'input.changed' || !context || context.signal.aborted) return;
    const entry = this.entries.get(pendingKey({ kind: 'input', scope: context.scope,
      input: { inputId: change.objectId, text: '', refs: [] }, focus: { scopeId: null, focusSeq: '0' } }));
    if (!entry || entry.request.streamEpoch !== epoch || !sameAuthorization(entry.request.scope, context.scope) ||
        entry.state === 'NEEDS_REVIEW' || entry.terminal) return;
    const data = record(change.data);
    if (data.status !== 'RECEIVED' && data.status !== 'NEEDS_TARGET' && data.status !== 'BOUND') return;
    const receivedSeq = isCounter(data.receivedSeq) ? data.receivedSeq : data.status === 'RECEIVED' ? change.seq : undefined;
    const scope = typeof data.boundScopeId === 'string' ? data.boundScopeId : undefined;
    const task = typeof data.boundTaskId === 'string' ? data.boundTaskId : undefined;
    const workspace = typeof data.boundWorkspaceId === 'string' ? data.boundWorkspaceId : undefined;
    const proof: InputEvidence = { inputId: change.objectId, status: data.status,
      ...(scope && { boundScopeId: scope }), ...(task && { boundTaskId: task }), ...(workspace && { boundWorkspaceId: workspace }),
    };
    entry.proof = proof;
    if (!receivedSeq) {
      if (entry.state !== 'CONFIRMED') this.update(context, entry, 'CONFIRMED');
      entry.done?.resolve('CONFIRMED');
      entry.eligible = true;
      this.pump();
      return;
    }
    void this.finish(context, entry, 'CONFIRMED', undefined, { ...proof, receivedSeq });
    entry.network?.abort();
  }

  private pump() {
    const context = this.context;
    const epoch = context?.epoch();
    if (!context || context.signal.aborted || !epoch || !this.hydrated) return;
    for (const urgent of [true, false]) {
      if (urgent ? this.urgent : this.normal) continue;
      const entry = [...this.entries.values()].find(item => item.eligible && !item.running && !item.terminal
        && sameAuthorization(item.request.scope, context.scope)
        && urgent === this.isControl(item.request));
      if (entry) {
        entry.running = true;
        if (urgent) this.urgent = true;
        else this.normal = true;
        void this.run(context, entry).finally(() => {
          entry.running = false;
          entry.network = undefined;
          const current = this.context;
          if (current && !sameAuthorization(entry.request.scope, current.scope)) this.forget(pendingKey(entry.request), entry);
          if (urgent) this.urgent = false;
          else this.normal = false;
          this.pump();
        });
      } else if (!urgent && this.nextFocus) {
        const work = this.nextFocus;
        this.nextFocus = undefined;
        this.normal = true;
        void this.reportFocus(context, work, epoch).finally(() => { this.normal = false; this.pump(); });
      }
    }
  }

  private async reportFocus(context: Context, work: FocusWrite, epoch: string) {
    const focus = work.value;
    const result = await attempt(() => this.transport.reportFocus(context.scope, focus, context.signal, epoch));
    if (context.signal.aborted) return;
    if (result.kind === 'rejected' && denied(result.code)) { context.pause(result.code); return; }
    if (this.desiredFocus !== focus || this.nextFocus) return;
    if (result.kind === 'ok') {
      const remaining = result.value.expiresAt ? Date.parse(result.value.expiresAt) - Date.now() : 0;
      if (remaining > 0) this.scheduleFocus(context, { value: focus, retries: 0 }, Math.max(1, remaining * 0.8));
    } else if (work.retries < this.limits.retries && (result.kind === 'unavailable' || result.kind === 'unknown' ||
        (result.code === 'RECOVERY_REQUIRED' && context.epoch() !== epoch))) {
      this.scheduleFocus(context, { value: focus, retries: work.retries + 1 },
        retryDelay(work.retries, result.kind === 'rejected' ? undefined : result.retryAfterMs));
    }
  }

  private scheduleFocus(context: Context, work: FocusWrite, ms: number) {
    this.renewal?.abort();
    this.renewal = new AbortController();
    const signal = this.renewal.signal;
    void delay(ms, signal).then(() => {
      if (!signal.aborted && !context.signal.aborted && this.desiredFocus === work.value) {
        this.nextFocus = work;
        this.pump();
      }
    });
  }

  private async run(context: Context, entry: Entry) {
    const controller = new AbortController();
    entry.network = controller;
    const signal = AbortSignal.any([context.signal, controller.signal]);
    const active = () => !signal.aborted && !entry.terminal;
    try { await entry.persisted; }
    catch { return; }
    if (!active()) return;
    const epoch = context.epoch();
    if (!epoch) return;
    if (!entry.request.streamEpoch) {
      const bound = immutable({ ...entry.request, streamEpoch: epoch });
      entry.persisted = Promise.resolve().then(() => this.store.put(bound));
      try { await entry.persisted; }
      catch {
        entry.persisted = Promise.resolve();
        if (active()) this.wait(context, entry, 'QUEUED', 'PENDING_STORE_UNAVAILABLE');
        return;
      }
      entry.request = bound;
    }
    let verifying = entry.state === 'VERIFYING' || !!entry.proof;
    const { request } = entry;
    for (let tries = 0; tries <= this.limits.retries && active(); tries++) {
      if (!context.epoch()) return;
      let result: ServerResult<Receipt>;
      if ((verifying || request.streamEpoch !== context.epoch()) && request.kind === 'input') {
        if (!entry.proof) this.update(context, entry, 'VERIFYING');
        delete entry.recheck;
        result = await attempt(() => this.transport.inputStatus(context.scope, request.input.inputId, signal));
        if (!active()) return;
        if (entry.recheck) {
          this.wait(context, entry, entry.proof ? 'CONFIRMED' : 'VERIFYING', 'SNAPSHOT_ADVANCED');
          return;
        }
        if (result.kind === 'rejected' && result.code === 'NOT_FOUND' && !entry.proof) {
          const currentEpoch = context.epoch();
          if (currentEpoch && request.streamEpoch !== currentEpoch) {
            await this.finish(context, entry, 'NEEDS_REVIEW', 'RECOVERY_REQUIRED');
            return;
          }
          if (!currentEpoch) return;
          if (entry.statusOnly) { this.wait(context, entry, 'VERIFYING', 'NOT_FOUND'); return; }
          verifying = false;
          result = await this.write(context, entry, request, false, signal);
        }
      } else {
        result = await this.write(context, entry, request, verifying, signal);
      }
      if (!active()) return;
      if (result.kind === 'ok' && this.matches(request, result.value)) {
        const receipt = 'inputId' in result.value && result.value.status === 'RECEIVED' && entry.proof
          ? { ...result.value, ...entry.proof } : result.value;
        await this.finish(context, entry, 'CONFIRMED', undefined, receipt);
        return;
      }
      if (result.kind === 'rejected') {
        if (denied(result.code)) {
          this.wait(context, entry, 'VERIFYING', result.code);
          context.pause(result.code);
        } else if (result.code === 'RECOVERY_REQUIRED') {
          await this.finish(context, entry, 'NEEDS_REVIEW', result.code);
        } else if (!entry.proof) await this.finish(context, entry, 'REJECTED', result.code);
        else this.wait(context, entry, 'CONFIRMED', result.code);
        return;
      }
      verifying ||= result.kind !== 'unavailable' || !!entry.proof;
      const state = entry.proof ? 'CONFIRMED' : verifying ? 'VERIFYING' : 'QUEUED';
      if (tries === this.limits.retries || entry.statusOnly) { this.wait(context, entry, state, 'RETRY_BUDGET'); return; }
      this.update(context, entry, state);
      await delay(retryDelay(tries, result.kind === 'ok' ? undefined : result.retryAfterMs), signal);
    }
  }

  private write(context: Context, entry: Entry, request: Pending, verifying: boolean, signal: AbortSignal): Promise<ServerResult<Receipt>> {
    this.update(context, entry, verifying ? 'VERIFYING' : 'SENDING');
    if (signal.aborted || !context.epoch()) return Promise.resolve({ kind: 'unknown' });
    return request.kind === 'input'
      ? attempt(() => this.transport.submitInput(request, signal))
      : attempt(() => this.transport.command(request, signal));
  }

  private matches(request: Pending, receipt: Receipt) {
    return pendingId(request) === ('inputId' in receipt ? receipt.inputId : receipt.commandId);
  }

  private update(context: Context, entry: Entry, state: Submission, code?: string, receipt?: Receipt) {
    entry.state = state;
    if (!context.signal.aborted) this.notify({ kind: 'submission', request: entry.request, state,
      ...(code !== undefined && { code }), ...(receipt !== undefined && { receipt }) });
  }

  private wait(context: Context, entry: Entry, state: Submission, code: string) {
    entry.eligible = !!entry.recheck && (state === 'VERIFYING' || !!entry.proof);
    if (entry.eligible) {
      delete entry.recheck;
      entry.statusOnly = true;
    }
    this.update(context, entry, state, code);
    if (entry.eligible) return;
    entry.done?.resolve(state);
    entry.done = undefined;
  }

  private async finish(context: Context, entry: Entry, state: Submission, code?: string, receipt?: Receipt) {
    const key = pendingKey(entry.request);
    if (entry.terminal) return;
    entry.terminal = true;
    entry.eligible = false;
    if (state !== 'NEEDS_REVIEW') {
      this.finished.set(key, { request: entry.request, state });
      this.finishedBytes += entry.bytes;
      while (this.finished.size > this.limits.pendingEntries || this.finishedBytes > this.limits.pendingBytes) {
        const oldest = this.finished.keys().next().value!;
        this.finishedBytes -= pendingSize(this.finished.get(oldest)!.request);
        this.finished.delete(oldest);
      }
    }
    this.update(context, entry, state, code, receipt);
    entry.done?.resolve(state);
    entry.done = undefined;
    if (state === 'NEEDS_REVIEW') return;
    await this.remove(context, entry);
  }

  private async remove(context: Context, entry: Entry) {
    if (entry.removing) return;
    entry.removing = true;
    try {
      await entry.persisted;
      await this.store.remove(entry.request);
      this.forget(pendingKey(entry.request), entry);
    } catch {
      if (!context.signal.aborted) this.fault('PENDING_STORE_UNAVAILABLE');
    } finally {
      entry.removing = false;
    }
  }

  private forget(key: string, entry: Entry) {
    if (this.entries.get(key) !== entry) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
  }
}
