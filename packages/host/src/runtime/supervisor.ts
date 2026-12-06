import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  encodeFrame, FrameReader, hostCapability, maxFrameBytes, protocolMajor, ProtocolError, sdkVersion, validateEnvelope,
} from '@personal-agent/protocol';
import type { ContextRequest, CredentialRequest, Envelope, HostMethod } from '@personal-agent/protocol';
import type { AuthorityClient } from '../storage/client.js';
import { digest, guard } from '../storage/store.js';
import { hostRequests } from '../transport/contracts.js';
import { requiresReadyInstance, type ExtensionPackage, type HostConfig, type Installation, type WorkerIdentity } from './model.js';
import { loadPackage, loadSkill } from './packages.js';
import type { PrivateConfig } from './private-config.js';
import { createProcessJob } from './windows-job.js';

type Slot = {
  installation: Installation;
  worker: WorkerIdentity;
  child: ChildProcessWithoutNullStreams;
  closeJob?: () => void;
  phase: 'STARTING' | 'ACTIVATING' | 'ACTIVE' | 'DRAINING' | 'STOPPING';
  expiresAt: number;
  pending: number;
  calls: number;
  logBytes: number;
  interval: number;
  reason?: string;
  settled: Promise<void>;
};

const startFile = fileURLToPath(new URL('./worker-bootstrap.js', import.meta.url));
const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  ['systemroot', 'path', 'temp', 'tmp', 'windir'].includes(key.toLowerCase())));
const packageError = (error: unknown) => error instanceof ProtocolError ? error.message : 'Extension package or process is unavailable';

export class Supervisor {
  private readonly running = new Map<string, Slot>();
  private readonly starting = new Map<string, Promise<void>>();
  private readonly retry = new Map<string, number>();
  private refreshing = false;
  private closing = false;
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly authority: AuthorityClient, private readonly config: HostConfig, private readonly privateConfig: PrivateConfig) {
    this.timer = setInterval(() => this.maintain(), 200);
    this.maintain();
  }

  size(): number { return this.running.size; }

  private maintain(): void {
    this.authority.maintain();
    const now = Date.now();
    for (const slot of this.running.values()) {
      if (slot.phase !== 'STOPPING' && now >= slot.expiresAt) {
        this.stop(slot, slot.phase === 'DRAINING' ? undefined : slot.phase === 'ACTIVE' ? 'HEARTBEAT_TIMEOUT' : 'STARTUP_TIMEOUT');
      }
      if (this.authority.state === 'UNAVAILABLE') this.stop(slot, 'AUTHORITY_UNAVAILABLE');
    }
    if (this.refreshing || this.closing || this.authority.state !== 'READY') return;
    this.refreshing = true;
    void this.refresh().catch(() => {}).finally(() => { this.refreshing = false; });
  }

  private async refresh(): Promise<void> {
    await this.authority.call('tick', []);
    const { items: all, activeCapabilities } = await this.authority.call('installations', []);
    if (this.closing) return;
    const active = new Set(activeCapabilities);
    for (const installation of all) {
      const slot = this.running.get(installation.id);
      const missing = installation.manifest.requires.find(dep => !dep.optional && !active.has(`${dep.capability}@${dep.major}`));
      if (slot) {
        if (installation.state === 'DRAINING' || !installation.desiredEnabled) this.drain(slot);
        else if (missing) this.stop(slot, `Missing required capability ${missing.capability}@${missing.major}`);
        continue;
      }
      if (installation.state === 'DRAINING' && !this.starting.has(installation.id)) {
        await this.authority.call('end', [installation.id, undefined, undefined, false, installation.version], true);
        continue;
      }
      if (installation.state === 'ACTIVE' && missing && installation.manifest.runtime === 'declarative') {
        await this.authority.call('end', [installation.id, undefined, `Missing required capability ${missing.capability}@${missing.major}`,
          false, installation.version], true);
        continue;
      }
      if (!installation.desiredEnabled || this.starting.has(installation.id) ||
        !['STARTING', 'BLOCKED'].includes(installation.state)) continue;
      const declarative = installation.manifest.runtime === 'declarative';
      if (installation.failures >= (this.config.limits?.restartLimit ?? 3) ||
        Date.now() < (this.retry.get(installation.id) ?? 0) || !declarative && this.running.size + this.starting.size >= 8) continue;
      if (missing) {
        if (installation.state === 'STARTING') await this.authority.call('end',
          [installation.id, undefined, `Missing required capability ${missing.capability}@${missing.major}`, false, installation.version], true);
        continue;
      }
      const work = this.launch(installation).finally(() => this.starting.delete(installation.id));
      this.starting.set(installation.id, work);
      if (declarative) await work;
    }
  }

  private async launch(installation: Installation): Promise<void> {
    let worker: WorkerIdentity | undefined;
    try {
      const pkg = await loadPackage(installation.digest, this.config.packages ?? {});
      if (this.closing) return;
      if (pkg.manifest.runtime === 'declarative') {
        guard(!pkg.entry && !pkg.manifest.provides.length, 'UNAVAILABLE',
          'Declarative extensions can only activate package resources');
        await this.authority.call('activateDeclarative', [installation.id, pkg.digest], true);
        return;
      }
      guard(pkg.manifest.runtime === 'process' && pkg.entry, 'UNAVAILABLE', 'This deployment has no verified launcher for the extension runtime');
      const init = await this.authority.call('start', [installation.id, pkg.digest], true);
      worker = { id: init.instanceId, kind: 'instance', generation: init.generation };
      if (this.closing) {
        await this.authority.call('end', [installation.id, worker.id], true);
        return;
      }
      this.spawn(installation, pkg, worker, init.unavailableOptional);
    } catch (error) {
      this.backoff(installation);
      if (error instanceof ProtocolError && ['INVALID_TRANSITION', 'STATE_CONFLICT'].includes(error.code)) return;
      await this.authority.call('end', [installation.id, worker?.id, packageError(error), true, installation.version], true).catch(() => {});
    }
  }

  private spawn(installation: Installation, pkg: ExtensionPackage, worker: WorkerIdentity, unavailableOptional: string[]): void {
    const memory = installation.manifest.limits.memoryMiB ?? 192;
    const cpu = installation.manifest.limits.cpuPercent ?? 25;
    const child = spawn(process.execPath, [`--max-old-space-size=${Math.floor(memory / 2)}`, startFile],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: environment });
    let resolveExit!: () => void;
    const slot: Slot = { child, installation, worker, phase: 'STARTING', pending: 0, calls: 0, logBytes: 0, interval: Date.now(),
      expiresAt: Date.now() + (this.config.limits?.handshakeMs ?? 8000), settled: new Promise(resolve => { resolveExit = resolve; }) };
    this.running.set(installation.id, slot);
    const reader = new FrameReader(frame => this.frame(slot, frame), () => this.stop(slot, 'IPC_FRAME_INVALID_OR_OVER_LIMIT'));
    child.stdout.on('data', (buffer: Buffer) => {
      if (slot.phase !== 'STOPPING') reader.push(buffer);
    });
    child.stderr.on('data', (buffer: Buffer) => {
      this.rollWindow(slot);
      slot.logBytes += buffer.length;
      if (slot.logBytes > 256 * 1024) this.stop(slot, 'LOG_RATE_LIMIT');
    });
    child.once('spawn', () => {
      if (slot.phase === 'STOPPING' || slot.phase === 'DRAINING') return;
      try {
        slot.closeJob = createProcessJob(child.pid!, memory, cpu).close;
        this.send(slot, 'control', 'initialize', { action: 'initialize', entry: pkg.entry, instanceId: worker.id, unavailableOptional });
      } catch (error) { this.stop(slot, packageError(error)); }
    });
    child.once('error', error => this.stop(slot, `PROCESS_START_FAILED:${'code' in error ? error.code : 'unknown'}`));
    child.stdin.on('error', () => {
      if (slot.phase !== 'DRAINING') this.stop(slot, 'IPC_DISCONNECTED');
    });
    child.once('close', code => {
      slot.closeJob?.();
      const reason = slot.reason ?? (['DRAINING', 'STOPPING'].includes(slot.phase) ? undefined : `PROCESS_EXIT:${code ?? 'killed'}`);
      if (reason) this.backoff(installation);
      void this.authority.call('end', [installation.id, worker.id, reason], true).catch(() => {}).finally(() => {
        this.running.delete(installation.id);
        resolveExit();
      });
    });
  }

  private rollWindow(slot: Slot): void {
    if (Date.now() - slot.interval < 1000) return;
    slot.interval = Date.now();
    slot.calls = 0;
    slot.logBytes = 0;
  }

  private frame(slot: Slot, frame: unknown): void {
    if (slot.phase === 'STOPPING') return;
    if (!validateEnvelope(frame) || frame.sender !== slot.worker.id || frame.workspaceId !== this.config.workspaceId ||
      frame.capability !== hostCapability || frame.contractMajor !== 1) throw new Error('Invalid IPC identity');
    this.rollWindow(slot);
    if (++slot.calls > 160) throw new Error('IPC rate exceeded');
    if (frame.kind === 'control') {
      if (frame.schema === 'ready' && slot.phase === 'STARTING') {
        const handshake = frame.payload as { sdkVersion?: unknown; protocol?: unknown; provides?: unknown };
        guard(handshake && handshake.protocol === protocolMajor && handshake.sdkVersion === sdkVersion &&
          digest(handshake.provides) === digest(slot.installation.manifest.provides), 'BAD_REQUEST', 'Extension handshake does not match its manifest');
        slot.phase = 'ACTIVATING';
        void this.authority.call('ready', [slot.installation.id, slot.worker.id], true).then(() => {
          if (slot.phase !== 'ACTIVATING') return;
          slot.phase = 'ACTIVE';
          slot.expiresAt = Date.now() + 2500;
          this.send(slot, 'control', 'activate', { action: 'activate' });
        }).catch(error => this.stop(slot, packageError(error)));
        return;
      }
      if (frame.schema === 'heartbeat' && slot.phase === 'ACTIVE') {
        slot.expiresAt = Date.now() + 2500;
        return;
      }
      if (slot.phase === 'DRAINING' && ['drained', 'ready', 'heartbeat'].includes(frame.schema)) return;
      throw new Error('Unexpected control message');
    }
    if ((slot.phase !== 'ACTIVE' && slot.phase !== 'DRAINING') || !['command', 'query'].includes(frame.kind) ||
      !Object.hasOwn(hostRequests, frame.schema)) throw new Error('Unexpected host port call');
    if (++slot.pending > slot.installation.manifest.limits.maxQueueItems) throw new Error('IPC queue exceeded');
    const method = frame.schema as HostMethod;
    void this.call(slot, method, frame).catch(() => this.stop(slot, 'IPC_RESPONSE_FAILED')).finally(() => slot.pending--);
  }

  private async call(slot: Slot, method: HostMethod, frame: Envelope): Promise<void> {
    let result: unknown;
    try {
      guard(slot.phase !== 'DRAINING' || !requiresReadyInstance(method), 'LEASE_STALE', 'Extension instance is draining');
      const input = hostRequests[method](frame.payload);
      this.privateConfig.checkPublic(input);
      const deadline = Math.min(frame.deadlineAt ?? Date.now() + 8000, Date.now() + 8000);
      let value: unknown;
      if (method === 'credential.read') {
        const request = input as CredentialRequest;
        const binding = this.privateConfig.binding(this.config.workspaceId, request.credentialRef);
        guard(binding, 'FORBIDDEN', 'Credential is outside this workspace');
        await this.authority.call('authorizeCredential', [slot.worker, request, binding, deadline], true);
        value = { apiKey: this.privateConfig.read(this.config.workspaceId, request.connectorId, request.credentialRef) };
      } else if (method === 'context.read') {
        const { context, selection } = await this.authority.call('contextForWorker', [slot.worker, input as ContextRequest, deadline]);
        const selectedSkill = selection && await loadSkill(selection, this.config.packages ?? {});
        const assembled = { ...context, selectedSkill };
        value = Buffer.byteLength(JSON.stringify(assembled)) <= maxFrameBytes - 1024 ? assembled : context;
      } else {
        value = await this.authority.call('hostCall', [slot.worker, method, input, deadline], method === 'work.renew' || method === 'gateway.admit');
      }
      guard(slot.phase !== 'DRAINING' || !requiresReadyInstance(method), 'COMMIT_UNKNOWN', 'Extension began draining before the host response');
      result = { ok: true, value };
    } catch (error) {
      const fault = error instanceof ProtocolError ? error : new ProtocolError('COMMIT_UNKNOWN', 'Host operation did not return a confirmed result');
      result = { ok: false, error: { code: fault.code, message: fault.message, currentVersion: fault.currentVersion, retryAfterMs: fault.retryAfterMs } };
    }
    if (slot.phase !== 'STOPPING') this.send(slot, 'ack', frame.schema, result, frame.messageId);
  }

  private send(slot: Slot, kind: Envelope['kind'], schema: string, payload: unknown, correlationId?: string): void {
    if (slot.child.stdin.writableLength > 128 * 1024) { this.stop(slot, 'IPC_OUTPUT_BACKPRESSURE'); return; }
    slot.child.stdin.write(encodeFrame({ protocolMajor, kind, capability: hostCapability, contractMajor: 1, schema,
      messageId: randomUUID(), workspaceId: this.config.workspaceId, sender: 'host', correlationId, payload }));
  }

  private drain(slot: Slot): void {
    if (slot.phase === 'DRAINING' || slot.phase === 'STOPPING') return;
    slot.phase = 'DRAINING';
    slot.expiresAt = Date.now() + (this.config.limits?.drainMs ?? 2500);
    this.send(slot, 'control', 'drain', { action: 'drain' });
  }

  private stop(slot: Slot, reason?: string): void {
    if (slot.phase === 'STOPPING') return;
    const intentional = slot.phase === 'DRAINING';
    slot.phase = 'STOPPING';
    slot.reason = reason ?? (intentional ? undefined : 'INSTANCE_STOPPED');
    if (slot.closeJob) slot.closeJob();
    else slot.child.kill();
  }

  private backoff(installation: Installation): void {
    this.retry.set(installation.id, Date.now() + (this.config.limits?.restartDelayMs ?? 500) * 2 ** Math.min(installation.failures, 4));
  }

  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.timer);
    await Promise.allSettled(this.starting.values());
    const slots = [...this.running.values()];
    for (const slot of slots) this.drain(slot);
    const deadline = setTimeout(() => {
      for (const slot of this.running.values()) this.stop(slot);
    }, this.config.limits?.drainMs ?? 2500);
    try { await Promise.all(slots.map(slot => slot.settled)); }
    finally { clearTimeout(deadline); }
  }
}
