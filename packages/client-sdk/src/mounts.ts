import type { Change, Command, MountResult, MountScope, Query, Renderer, ScopedCommand, ServerResult, Submission, UiBridge, UiPort } from './types.js';
import { denied, immutable, isLater, record, rejected } from './util.js';

type Session = { scope: MountScope; close(): void };
type Binder = (args: unknown, scope: MountScope) => ScopedCommand | undefined;

const withVersion = (args: unknown, scope: MountScope): ScopedCommand | undefined => {
  const expectedVersion = scope.objectVersion;
  return expectedVersion === undefined ? undefined : { args, expectedVersion };
};
const taskControl: Binder = (args, scope) => {
  const { runId } = record(args);
  return scope.object.kind === 'task' && typeof runId === 'string' ? withVersion({ runId }, scope) : undefined;
};
const scopedCommands: Readonly<Record<string, Binder>> = {
  'turn.stop': (_, scope) => scope.object.kind === 'turn' ? { args: {} } : undefined,
  'task.pause': taskControl,
  'task.resume': taskControl,
  'task.cancel': taskControl,
  'task.rename': (args, scope) => {
    const { title } = record(args);
    return scope.object.kind === 'task' && typeof title === 'string' ? withVersion({ title }, scope) : undefined;
  },
};

export class Mounts {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly commands: Readonly<Record<string, Binder>> | undefined,
    private readonly current: (scope: MountScope) => boolean,
    private readonly resolve: (port: UiPort, scope: MountScope, signal: AbortSignal) => ReturnType<UiPort['resolve']>,
    private readonly query: (request: Query, signal: AbortSignal) => Promise<ServerResult<unknown>>,
    private readonly command: (command: Command) => Promise<Submission>) {}

  close(objectId?: string) {
    for (const session of this.sessions.values()) {
      const { object, objectVersion } = session.scope;
      const versionId = object.versionId ?? (object.kind === 'artifact' ? objectVersion : undefined);
      if (objectId === undefined || object.id === objectId || versionId === objectId) session.close();
    }
  }

  observe(change: Change<unknown>) {
    if (change.kind === 'access.changed' && record(change.data).kind === 'extension-contributions') {
      this.close();
      return;
    }
    if (change.kind === 'ui.contribution.changed') {
      this.close(change.scopeId ?? change.objectId);
      return;
    }
    for (const session of this.sessions.values()) {
      const { object, objectVersion } = session.scope;
      if (change.objectId === object.id && objectVersion && change.version && isLater(change.version, objectVersion)) session.close();
    }
  }

  async mount(request: MountScope, port: UiPort, renderer: Renderer, outerSignal?: AbortSignal): Promise<MountResult> {
    const scope = immutable(request);
    if (!this.current(scope) || outerSignal?.aborted) return { kind: 'fallback', code: 'STALE_MOUNT' };
    this.sessions.get(scope.slot)?.close();
    const controller = new AbortController();
    const { signal } = controller;
    let dispose: (() => void) | undefined;
    let onClosed!: (result: MountResult) => void;
    const closed = new Promise<MountResult>(resolve => { onClosed = resolve; });
    const session: Session = { scope, close: () => {
      if (signal.aborted) return;
      controller.abort();
      outerSignal?.removeEventListener('abort', session.close);
      if (this.sessions.get(scope.slot) === session) this.sessions.delete(scope.slot);
      onClosed({ kind: 'fallback', code: 'STALE_MOUNT' });
      try { dispose?.(); } catch { /* The renderer owns its resources. */ }
    } };
    this.sessions.set(scope.slot, session);
    outerSignal?.addEventListener('abort', session.close, { once: true });
    const active = () => !signal.aborted && this.current(scope);
    const mounting = async (): Promise<MountResult> => {
      const resolved = await this.resolve(port, scope, signal);
      if (!active()) return { kind: 'fallback', code: 'STALE_MOUNT' };
      if (resolved.kind !== 'ok') return { kind: 'fallback', code: resolved.kind === 'rejected' ? resolved.code : 'CONTRIBUTION_UNAVAILABLE' };
      const selected = resolved.value.find(item => item.slot === scope.slot);
      if (!selected) return { kind: 'fallback', code: 'NO_CONTRIBUTION' };
      const contribution = immutable(selected);
      const bridge: UiBridge = {
        query: async (request, outer) => {
          if (!active()) return rejected('STALE_MOUNT');
          if (!contribution.queries.includes(request.key) || Object.keys(request.args).length !== 0) return rejected('FORBIDDEN');
          const { id, kind, versionId } = scope.object;
          const result = await this.query({ key: request.key,
            args: { id, kind, ...((versionId ?? scope.objectVersion) && { versionId: versionId ?? scope.objectVersion }) },
            ...(kind !== 'artifact' && { objectKey: id }), ...(request.cursor !== undefined && { cursor: request.cursor }),
            ...(request.limit !== undefined && { limit: request.limit }),
          }, outer ? AbortSignal.any([signal, outer]) : signal);
          if (!active()) return rejected('STALE_MOUNT');
          if (result.kind === 'rejected' && denied(result.code)) session.close();
          return result;
        },
        command: async request => {
          if (!active() || !contribution.commands.includes(request.type)) return 'REJECTED';
          const bind = this.commands && Object.hasOwn(this.commands, request.type) ? this.commands[request.type]
            : Object.hasOwn(scopedCommands, request.type) ? scopedCommands[request.type] : undefined;
          const scoped = bind?.(request.args, scope);
          if (!scoped || !active()) return 'REJECTED';
          return this.command({ ...scoped, commandId: crypto.randomUUID(), type: request.type, targetId: scope.object.id });
        },
      };
      const cleanup = await renderer.mount(contribution, bridge, signal);
      if (!active()) {
        cleanup();
        return { kind: 'fallback', code: 'STALE_MOUNT' };
      }
      dispose = cleanup;
      return { kind: 'mounted', dispose: session.close };
    };
    const result = await Promise.race([
      mounting().catch((): MountResult => ({ kind: 'fallback', code: 'RENDERER_UNAVAILABLE' })),
      closed,
    ]);
    if (result.kind === 'fallback') session.close();
    return result;
  }
}
