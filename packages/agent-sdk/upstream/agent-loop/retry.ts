export class RetryWait {
  #wake?: () => void;
  #timer?: ReturnType<typeof setTimeout>;
  #paused = false;

  pause() { this.#paused = true; clearTimeout(this.#timer); }
  resume() { if (!this.#wake) throw new Error('当前状态不能重试'); this.#wake(); }

  async run(signal: AbortSignal, delay: number, enter: () => Promise<void>, decide: () => Promise<string>) {
    this.#paused = false;
    let wake: () => void;
    const waiting = new Promise<void>(resolve => { wake = resolve; });
    this.#wake = () => { clearTimeout(this.#timer); wake(); };
    const abort = () => this.#wake?.();
    signal.addEventListener('abort', abort, { once: true });
    try {
      await enter();
      const action = await decide();
      if (action === 'wait') this.pause();
      else if (action !== 'retry') throw new Error('重试 hook 返回了无效决定');
      if (signal.aborted) throw signal.reason;
      if (!this.#paused) {
        const deadline = Date.now() + delay;
        const schedule = () => {
          const remaining = deadline - Date.now();
          this.#timer = setTimeout(remaining > 2147483647 ? schedule : () => this.#wake?.(), Math.min(remaining, 2147483647));
        };
        schedule();
      }
      await waiting;
      if (signal.aborted) throw signal.reason;
    } finally { clearTimeout(this.#timer); this.#wake = undefined; signal.removeEventListener('abort', abort); }
  }
}
