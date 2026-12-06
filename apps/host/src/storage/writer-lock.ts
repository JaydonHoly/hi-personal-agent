import { closeSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ProtocolError } from '@personal-agent/protocol';

const require = createRequire(import.meta.url);

export function acquireWriter(directory: string): () => void {
  const lockPath = join(directory, '.writer.lock');
  const koffi = require('koffi') as typeof import('koffi');
  if (process.platform === 'win32') {
    const kernel = koffi.load('kernel32.dll');
    const open = kernel.func('CreateFileW', 'intptr_t', ['str16', 'uint32_t', 'uint32_t', 'void*', 'uint32_t', 'uint32_t', 'void*']);
    const close = kernel.func('CloseHandle', 'int32_t', ['intptr_t']);
    const handle = open(lockPath, 0xc0000000, 0, null, 4, 0x80, null) as number | bigint;
    if (handle === -1 || handle === -1n) throw new ProtocolError('UNAVAILABLE', 'Workspace writer is locked or inaccessible');
    return () => { close(handle); };
  }
  const library = process.platform === 'linux' ? 'libc.so.6' : process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : undefined;
  if (!library) throw new ProtocolError('UNAVAILABLE', 'Workspace writer locking is unavailable on this platform');
  const flock = koffi.load(library).func('int flock(int fd, int op)');
  const fd = openSync(lockPath, 'a', 0o600);
  try {
    if (flock(fd, 2 | 4) !== 0) throw new ProtocolError('UNAVAILABLE', 'Workspace writer is already locked');
    return () => closeSync(fd);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
