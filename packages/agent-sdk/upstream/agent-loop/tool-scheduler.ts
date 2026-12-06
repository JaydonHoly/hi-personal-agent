type Request = { safe: boolean; signal: AbortSignal; resolve: (release: () => void) => void; reject: (reason: any) => void; abort: () => void };

export class ToolScheduler {
  #limit: number;
  #active = 0;
  #exclusive = false;
  #queue: Request[] = [];

  constructor(maxParallelToolCalls: number) {
    if (!Number.isSafeInteger(maxParallelToolCalls) || maxParallelToolCalls < 1) throw new TypeError('并行工具数量无效');
    this.#limit = maxParallelToolCalls;
  }

  acquire(isConcurrencySafe: boolean, signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const request: Request = { safe: isConcurrencySafe, signal, resolve, reject, abort: () => {
        this.#queue.splice(this.#queue.indexOf(request), 1);
        reject(signal.reason);
        this.#drain();
      } };
      this.#queue.push(request);
      signal.addEventListener('abort', request.abort, { once: true });
      this.#drain();
    });
  }

  #drain() {
    while (this.#queue.length && !this.#exclusive && this.#active < this.#limit) {
      const request = this.#queue[0];
      if (!request.safe && this.#active) return;
      this.#queue.shift();
      request.signal.removeEventListener('abort', request.abort);
      this.#active++;
      if (!request.safe) this.#exclusive = true;
      request.resolve(() => {
        this.#active--;
        if (!request.safe) this.#exclusive = false;
        this.#drain();
      });
    }
  }
}
