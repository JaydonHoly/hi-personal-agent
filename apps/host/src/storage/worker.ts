import { parentPort, workerData } from 'node:worker_threads';
import { ProtocolError } from '@personal-agent/protocol';
import { Authority, type AuthorityConfig } from './authority.js';

const port = parentPort!;
function start(): void {
  let authority: Authority;
  try {
    authority = new Authority(workerData as AuthorityConfig);
  } catch (error) {
    port.postMessage({ kind: 'blocked', reason: error instanceof ProtocolError ? error.code : 'JOURNAL_UNAVAILABLE' });
    port.close();
    return;
  }
  port.postMessage({ kind: 'ready', epoch: authority.header().epoch });
  let stopping = false;
  port.on('message', (request: { id: number; method: keyof Authority; args: unknown[] }) => {
    if (stopping) return;
    try {
      const value = Reflect.apply(authority[request.method], authority, request.args);
      port.postMessage({ id: request.id, value });
      if (request.method === 'close') {
        stopping = true;
        port.close();
      }
    } catch (error) {
      if (error instanceof ProtocolError) {
        port.postMessage({ id: request.id, fault: {
          code: error.code, message: error.message, currentVersion: error.currentVersion, retryAfterMs: error.retryAfterMs,
        } });
        if (error.code === 'COMMIT_UNKNOWN') {
          stopping = true;
          try { authority.close(); } finally { port.close(); }
        }
        return;
      }
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      process.stderr.write(`Authority request ${request.method} failed (${code ?? 'internal'}).\n`);
      port.postMessage({ id: request.id, fault: { code: 'UNAVAILABLE', message: 'Authority could not complete the request' } });
    }
  });
}

start();
