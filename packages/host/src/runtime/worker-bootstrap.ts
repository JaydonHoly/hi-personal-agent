import { Console } from 'node:console';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  encodeFrame, FrameReader, hostCapability, protocolMajor, ProtocolError, sdkVersion, validateEnvelope,
} from '@personal-agent/protocol';
import type { Envelope, HostCalls, HostMethod } from '@personal-agent/protocol';
import { createHostClient, type Extension, type ExtensionContext, type HostTransport } from '@personal-agent/extension-sdk';
import { createHostExecution } from '../transport/execution.js';

type Init = { action: 'initialize'; entry: string; instanceId: string; unavailableOptional: string[] };
type Message = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; currentVersion?: string; retryAfterMs?: number } };
const controller = new AbortController();
const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>();
const write = process.stdout.write.bind(process.stdout);
globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
let scope: { workspaceId: string; instance: Init } | undefined;
let extension: Extension;
let lifecycle: 'STARTING' | 'READY' | 'ACTIVE' | 'DRAINING' = 'STARTING';
let initialization: Promise<void> | undefined;
let extensionRun: Promise<void> | undefined;
let pulse: NodeJS.Timeout | undefined;

function send(kind: Envelope['kind'], schema: string, payload: unknown, messageId = randomUUID() as string, deadlineAt?: number): void {
  if (!scope) throw new Error('No host scope');
  write(encodeFrame({ protocolMajor, kind, capability: hostCapability, contractMajor: 1, schema,
    messageId, workspaceId: scope.workspaceId, sender: scope.instance.instanceId, deadlineAt, payload }));
}

const call: HostTransport = <Method extends HostMethod>(method: Method, request: HostCalls[Method]['request'], signal?: AbortSignal) => {
  if (lifecycle !== 'ACTIVE' && lifecycle !== 'DRAINING') return Promise.reject(new ProtocolError('UNAVAILABLE', 'Extension is not active'));
  if (pending.size >= 64 || process.stdout.writableLength >= 128 * 1024) return Promise.reject(new ProtocolError('RATE_LIMITED', 'IPC send window is full'));
  if (signal?.aborted) return Promise.reject(signal.reason);
  const messageId = randomUUID();
  const duration = 8000;
  return new Promise<unknown>((resolve, reject) => {
    const finish = (callback: (value: unknown) => void, value: unknown) => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      pending.delete(messageId);
      callback(value);
    };
    const abort = () => finish(reject, signal?.reason);
    const timeout = setTimeout(() => finish(reject, new ProtocolError('COMMIT_UNKNOWN', 'Host response deadline exceeded')), duration);
    signal?.addEventListener('abort', abort, { once: true });
    pending.set(messageId, { resolve: value => finish(resolve, value), reject: error => finish(reject, error) });
    try { send(method === 'context.read' || method === 'connection.list' ? 'query' : 'command', method, request, messageId, Date.now() + duration); }
    catch (error) { finish(reject, error); }
  }) as Promise<HostCalls[Method]['response']>;
};

function exit(code: number): void {
  clearInterval(pulse);
  controller.abort();
  process.stdout.end(() => process.exit(code));
}

async function control(envelope: Envelope): Promise<void> {
  const value = envelope.payload as { action: string };
  if (!scope) {
    if (value.action === 'drain') return exit(0);
    if (value.action !== 'initialize') throw new Error('Missing host startup');
    const instance = value as Init;
    scope = { workspaceId: envelope.workspaceId, instance };
    initialization = (async () => {
      const module: { default: Extension } = await import(pathToFileURL(instance.entry).href);
      extension = module.default;
      if (!extension || typeof extension.start !== 'function') throw new Error('Invalid extension entry');
      if (!controller.signal.aborted) await extension.prepare?.(controller.signal);
    })();
    await initialization;
    if (controller.signal.aborted) return;
    lifecycle = 'READY';
    send('control', 'ready', { protocol: protocolMajor, sdkVersion, provides: extension.provides });
    return;
  }
  if (value.action === 'activate' && lifecycle === 'READY') {
    lifecycle = 'ACTIVE';
    pulse = setInterval(() => send('control', 'heartbeat', {}), 500);
    const context: ExtensionContext = { host: createHostClient(call), signal: controller.signal,
      unavailableOptional: scope.instance.unavailableOptional,
      execution: (planner, query) => createHostExecution(call, query, planner) };
    extensionRun = Promise.resolve(extension.start(context)).catch(() => {
      if (!controller.signal.aborted) exit(1);
    });
  } else if (value.action === 'drain' && lifecycle !== 'DRAINING') {
    lifecycle = 'DRAINING';
    controller.abort();
    await initialization?.catch(() => {});
    await extension?.stop?.();
    await extensionRun;
    send('control', 'drained', {});
    exit(0);
  }
}

const reader = new FrameReader(frame => {
  if (!validateEnvelope(frame) || frame.sender !== 'host' || frame.capability !== hostCapability ||
    frame.contractMajor !== 1 || scope && frame.workspaceId !== scope.workspaceId) return exit(1);
  if (frame.kind === 'control') void control(frame).catch(() => {
    if (lifecycle !== 'DRAINING' || frame.schema === 'drain') exit(1);
  });
  if ((frame.kind === 'ack' || frame.kind === 'reply') && frame.correlationId) {
    const call = pending.get(frame.correlationId);
    if (call) {
      const result = frame.payload as Message;
      if (result.ok) call.resolve(result.value);
      else call.reject(new ProtocolError(result.error.code, result.error.message, result.error.currentVersion, result.error.retryAfterMs));
    }
  }
}, () => exit(1));
process.stdin.on('data', (part: Buffer) => reader.push(part));
process.stdin.once('end', () => exit(0));
process.stdout.once('error', () => process.exit(1));
