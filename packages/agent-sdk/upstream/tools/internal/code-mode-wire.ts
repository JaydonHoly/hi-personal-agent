import type { Readable, Writable } from 'node:stream';

export const maxCodeSourceBytes = 16 * 1024;
export const maxCodeResultBytes = 8 * 1024;
export const maxCodeFrameBytes = 64 * 1024;
export const maxCodeTransferBytes = 256 * 1024;
export const maxCodeCalls = 8;

export async function* codeFrames(input: Readable): AsyncGenerator<{ value: unknown; bytes: number }> {
  let tail = '';
  for await (const chunk of input.setEncoding('utf8')) {
    const lines = (tail + chunk).split('\n');
    tail = lines.pop()!;
    if (Buffer.byteLength(tail) > maxCodeFrameBytes) throw new Error('Code Mode 消息超出字节上限');
    for (const line of lines) {
      const bytes = Buffer.byteLength(line);
      if (bytes > maxCodeFrameBytes) throw new Error('Code Mode 消息超出字节上限');
      yield { value: JSON.parse(line), bytes };
    }
  }
  if (tail) throw new Error('Code Mode 消息不完整');
}

export async function sendCodeFrame(output: Writable, value: unknown) {
  const body = JSON.stringify(value);
  const bytes = Buffer.byteLength(body);
  if (bytes > maxCodeFrameBytes) throw new Error('Code Mode 消息超出字节上限');
  await new Promise<void>((resolve, reject) => output.write(body + '\n', error => error ? reject(error) : resolve()));
  return bytes;
}
