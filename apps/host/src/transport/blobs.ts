import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, mkdir, stat, unlink } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { guard, iso } from '../storage/store.js';

export class Blobs {
  constructor(private readonly directory: string) {}

  async upload(source: IncomingMessage, expected: { size: number; sha256: string }): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const temp = resolve(this.directory, '.upload-' + randomUUID());
    const final = resolve(this.directory, expected.sha256);
    const hash = createHash('sha256');
    let size = 0;
    const parts = async function* () {
      for await (const chunk of source.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        size += chunk.length;
        guard(size <= expected.size, 'BAD_REQUEST', 'Upload exceeds declared size');
        hash.update(chunk);
        yield chunk;
      }
    };
    try {
      await pipeline(Readable.from(parts()), createWriteStream(temp, { flags: 'wx', flush: true }));
      guard(size === expected.size && hash.digest('hex') === expected.sha256, 'STATE_CONFLICT', 'Upload size or digest differs');
      try { await link(temp, final); }
      catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) throw error;
        guard((await stat(final)).size === expected.size, 'STATE_CONFLICT', 'Stored content integrity differs');
      }
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  async download(res: ServerResponse, version: { size: number; mime: string; sha256: string; createdAt: number }): Promise<void> {
    const path = resolve(this.directory, version.sha256);
    const info = await stat(path).catch(() => undefined);
    guard(info?.isFile() && info.size === version.size, 'UNAVAILABLE', 'Published content is currently unavailable');
    res.writeHead(200, { 'Content-Type': version.mime, 'Content-Length': version.size, 'Content-Disposition': 'attachment',
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Last-Modified': new Date(iso(version.createdAt)).toUTCString() });
    await pipeline(createReadStream(path), res);
  }
}
