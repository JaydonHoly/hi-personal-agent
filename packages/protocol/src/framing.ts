import { maxFrameBytes } from './index.js';

export class FrameReader {
  private fragments: Buffer[] = [];
  private bytes = 0;
  private failed = false;
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });

  constructor(private readonly receive: (frame: unknown) => void, private readonly invalid: () => void) {}

  push(chunk: Buffer): void {
    if (this.failed) return;
    let start = 0;
    try {
      while (start < chunk.length) {
        const delimiter = chunk.indexOf(10, start);
        const fragment = chunk.subarray(start, delimiter < 0 ? undefined : delimiter);
        this.bytes += fragment.length;
        if (this.bytes > maxFrameBytes) throw new Error('Frame limit exceeded');
        if (fragment.length) this.fragments.push(fragment);
        if (delimiter < 0) return;
        const frame: unknown = JSON.parse(this.decoder.decode(Buffer.concat(this.fragments, this.bytes)));
        this.fragments = [];
        this.bytes = 0;
        this.receive(frame);
        if (this.failed) return;
        start = delimiter + 1;
      }
    } catch {
      this.failed = true;
      this.invalid();
    }
  }
}

export function encodeFrame(message: unknown): string {
  const frame = JSON.stringify(message);
  if (Buffer.byteLength(frame) > maxFrameBytes) throw new Error('Frame limit exceeded');
  return frame + '\n';
}
