import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { ProtocolError } from '@personal-agent/protocol';
import type { Authority, AuthorityConfig } from './authority.js';
import { acquireWriter } from './writer-lock.js';

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };
type Reply = {
  kind?: 'ready' | 'blocked'; id: number; value: unknown; reason?: string; epoch?: string;
  fault?: { code: string; message: string; currentVersion?: string; retryAfterMs?: number };
};

export class AuthorityClient {
  private worker?: Worker;
  private pending = new Map<number, Pending>();
  private sequence = 0;
  state: 'STARTING' | 'READY' | 'UNAVAILABLE' = 'STARTING';
  reason?: string;
  epoch?: string;
  private closing = false;
  private nextStart = 0;

  constructor(private readonly config: AuthorityConfig) {}

  maintain(): void {
    if (this.closing || this.worker || this.reason === 'JOURNAL_CORRUPT' || this.reason === 'CONNECTOR_CONFLICT' ||
      Date.now() < this.nextStart) return;
    this.state = 'STARTING';
    let release: (() => void) | undefined;
    let worker: Worker;
    try {
      release = acquireWriter(this.config.directory);
      worker = new Worker(new URL('./worker.js', import.meta.url), { workerData: this.config });
    } catch {
      release?.();
      this.state = 'UNAVAILABLE';
      this.reason = 'WRITER_UNAVAILABLE';
      this.nextStart = Date.now() + 1500;
      return;
    }
    this.worker = worker;
    worker.on('message', (reply: Reply) => {
      if (reply.kind === 'ready') {
        this.epoch = reply.epoch;
        this.state = 'READY';
        this.reason = undefined;
        return;
      }
      if (reply.kind === 'blocked') {
        this.state = 'UNAVAILABLE';
        this.reason = reply.reason;
        return;
      }
      const pending = this.pending.get(reply.id);
      if (!pending) return;
      this.pending.delete(reply.id);
      const fault = reply.fault;
      if (fault) pending.reject(new ProtocolError(fault.code, fault.message, fault.currentVersion, fault.retryAfterMs));
      else pending.resolve(reply.value);
    });
    worker.on('error', error => {
      const code = 'code' in error ? error.code : 'internal';
      process.stderr.write(`Authority worker unavailable (${code}).\n`);
    });
    worker.once('exit', () => {
      release?.();
      this.epoch = undefined;
      this.state = 'UNAVAILABLE';
      this.worker = undefined;
      this.nextStart = Date.now() + 1500;
      for (const pending of this.pending.values()) pending.reject(new ProtocolError('COMMIT_UNKNOWN', 'Authority connection lost'));
      this.pending.clear();
    });
  }

  call<K extends keyof Authority>(method: K, args: Parameters<Authority[K]>, reserved = false): Promise<ReturnType<Authority[K]>> {
    const worker = this.worker;
    if (!worker || this.state !== 'READY') return Promise.reject(new ProtocolError('UNAVAILABLE', 'Authority is unavailable', undefined, 1000));
    if (this.pending.size >= (reserved ? 128 : 96)) {
      return Promise.reject(new ProtocolError('RATE_LIMITED', 'Authority request queue is full', undefined, 250));
    }
    const id = ++this.sequence;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, method, args });
      } catch {
        this.pending.delete(id);
        reject(new ProtocolError('UNAVAILABLE', 'Authority request was not sent'));
      }
    }) as Promise<ReturnType<Authority[K]>>;
  }

  async close(): Promise<void> {
    this.closing = true;
    const worker = this.worker;
    if (!worker) return;
    const exited = once(worker, 'exit');
    if (this.state === 'READY') {
      try { await this.call('close', [], true); } catch { await worker.terminate(); }
    } else await worker.terminate();
    await exited;
  }
}
