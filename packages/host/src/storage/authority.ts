import { randomUUID } from 'node:crypto';
import type { ExecutionPage, OperationState, StepState, Wait } from '@personal-agent/execution-sdk';
import type { AdvanceCheckpoint, ConnectionHealth, ConnectionQuery, ContextRequest, CredentialRequest, DeliveryClaim, DeliveryReport,
  HostCalls, HostMethod, LeaseRef, OperationDispatch, DispatchResult, PlanResult, PrepareOperation, ReplyResult, ResolverResult, UiTarget,
  VerifiedInput, WorkReport, WorkSpec } from '@personal-agent/protocol';
import type { ToolCall } from '@personal-agent/builtin/agent-adapter';
import { Access } from '../domains/access/index.js';
import { Artifacts, type ArtifactActor, type UploadRequest } from '../domains/artifacts/index.js';
import { Events } from '../domains/events/index.js';
import { Operations } from '../domains/execution/operations.js';
import { WorkQueue, type Route } from '../domains/execution/queue.js';
import { Sessions, type CrossInputLink } from '../domains/sessions/index.js';
import { Tasks } from '../domains/tasks/index.js';
import { Devices } from '../runtime/devices.js';
import { Contributions } from '../runtime/contributions.js';
import { agentProvider, bashAction, bashCapability, requiresReadyInstance, type BusinessCommand, type BusinessInput, type ExtensionPackage, type HostConfig,
  type WorkerIdentity } from '../runtime/model.js';
import type { CredentialBinding } from '../runtime/private-config.js';
import { Registry, type ExtensionCommand } from '../runtime/registry.js';
import { commandArgs, outcomeContracts, validateIngress } from '../transport/contracts.js';
import { digest, guard, iso, json, must, parse, Store } from './store.js';

export type AuthorityConfig = Pick<HostConfig, 'workspaceId' | 'ownerId' | 'channels' | 'providers' | 'limits' | 'modelConnectorId' | 'agent'> & {
  directory: string;
  modelBinding?: CredentialBinding & { ref: string };
};
export type Collection = 'events' | 'tasks' | 'chats';
export type ListKey = { seq: string; id: string };
export const maxListKey: ListKey = { seq: '9223372036854775807', id: '~' };
const agentCapabilities = ['agent.resolve', 'agent.reply'];

export class Authority {
  private readonly db: Store;
  private readonly queue: WorkQueue;
  private readonly sessions: Sessions;
  private readonly ops: Operations;
  private readonly access: Access;
  private readonly artifacts: Artifacts;
  private readonly devices: Devices;
  private readonly events: Events;
  private readonly tasks: Tasks;
  private readonly registry: Registry;
  private readonly contributions: Contributions;

  constructor(private readonly config: AuthorityConfig) {
    this.db = new Store(config.directory, config.workspaceId, config.ownerId);
    this.queue = new WorkQueue(this.db, config.limits?.leaseMs ?? 30_000, config.modelConnectorId, config.agent?.bash);
    this.access = new Access(this.db);
    this.artifacts = new Artifacts(this.db);
    this.devices = new Devices(this.db);
    this.ops = new Operations(this.db, this.queue, this.access, id => this.sessions.publishTurnChange(id),
      config.agent?.bash?.connectorId);
    this.sessions = new Sessions(this.db, this.queue, (turnId, route, result) => this.ops.registerDelivery(turnId, route, result),
      id => this.artifacts.version({ id: this.config.ownerId, owner: true }, id),
      id => this.ops.stopTurnTools(id));
    this.events = new Events(this.db, this.sessions);
    this.tasks = new Tasks(this.db, this.queue, this.sessions, work => this.ops.cancelTurnTool(work));
    this.registry = new Registry(this.db, config);
    if (config.modelBinding) {
      const external = this.externalAgentCapabilities();
      config.providers = { ...config.providers };
      for (const capability of agentCapabilities) {
        if (!external.has(capability)) config.providers[capability + '@1'] ??= agentProvider;
      }
    }
    this.contributions = new Contributions(this.db, this.registry);
    this.queue.onLoss = (work, canResume, now) => this.ops.loss(work, canResume, now);
    this.queue.onState = (work, state) => {
      if (work.kind === 'REPLY') {
        if (state === 'RUNNING') this.sessions.turnStatus(work.id, 'RUNNING');
        if (state === 'READY') this.sessions.turnStatus(work.id, 'QUEUED');
        if (state === 'FAILED') this.sessions.turnStatus(work.id, 'FAILED');
      } else if (work.kind === 'RESOLVE_INPUT' && state === 'FAILED') this.sessions.needsTarget(this.sessions.input(work.id));
      else if (work.kind === 'DELIVERY' && state === 'RUNNING') this.ops.notification(work.id, 'SENDING');
      else if (work.kind === 'DELIVERY' && (state === 'READY' || state === 'WAITING')) this.ops.notification(work.id, 'PENDING');
      else this.tasks.onWork(work, state);
    };
    try {
      const reservedConnectors = Object.keys(config.channels ?? {});
      if (config.agent?.bash) reservedConnectors.push(config.agent.bash.connectorId);
      guard(!this.db.get(`SELECT 1 FROM connectors WHERE workspace_id=:ws AND kind='mcp'
        AND id IN (SELECT value FROM json_each(?)) LIMIT 1`, json(reservedConnectors)),
      'CONNECTOR_CONFLICT', 'A channel or Bash connector ID is already registered for MCP');
      while (this.db.transaction(() => this.ops.recoverPartial(16, runId => this.tasks.recoverTurnTool(runId))) === 16) {}
      this.db.transaction(() => {
        const binding = config.modelBinding;
        if (binding) {
          const connector = this.modelConnector();
          guard(!reservedConnectors.includes(binding.connectorId) && (!connector || connector.kind === 'model'),
            'CONNECTOR_CONFLICT', 'The configured model connection belongs to another capability');
          if (connector?.credentialRef !== binding.ref) this.putConnector({
            ...(connector && { targetId: binding.connectorId, expectedVersion: connector.version }),
            args: { kind: 'model', settings: connector ? parse(connector.settings) : {}, credentialRef: binding.ref },
          }, binding);
        }
        const oldWorkers = new Set(this.registry.bootRecovery());
        for (const { worker_id } of this.db.all<{ worker_id: string }>("SELECT DISTINCT worker_id FROM attempts WHERE workspace_id=:ws AND state='ACTIVE'")) {
          oldWorkers.add(worker_id);
        }
        for (const id of oldWorkers) this.queue.expire(id);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void { this.db.close(); }
  header() { return this.db.header(); }
  health() { return { authority: 'READY', streamEpoch: this.db.header().epoch, dispatchPaused: Boolean(this.db.header().paused) }; }
  executionStatus() { return this.ops.status(); }
  extensions(query?: string) {
    const items = this.registry.list();
    const instances = this.registry.instances();
    if (!query) return { items, instances };
    const term = query.toLowerCase();
    const matched = items.filter(item => item.id.includes(term) || item.manifest.description?.toLowerCase().includes(term));
    const ids = new Set(matched.map(item => item.id));
    return { items: matched, instances: instances.filter(item => ids.has(item.extensionId)) };
  }
  installations() { return { items: this.registry.list(), activeCapabilities: this.registry.activeCapabilities() }; }
  extensionInfo(id: string) {
    const item = this.registry.get(id);
    guard(item && item.state !== 'REMOVED', 'NOT_FOUND', 'Extension is not installed');
    return { digest: item.digest, packageVersion: item.manifest.version };
  }
  extensionCommand(id: string, request: ExtensionCommand, pkg?: ExtensionPackage) {
    return this.db.transaction(() => this.registry.command(this.config.ownerId, id, request, pkg));
  }
  start(id: string, digest: string) { return this.db.transaction(() => this.registry.start(id, digest)); }
  activateDeclarative(id: string, digest: string) {
    this.db.transaction(() => {
      guard(this.registry.get(id)?.manifest.runtime === 'declarative', 'STATE_CONFLICT', 'Extension runtime has changed');
      const { instanceId } = this.registry.start(id, digest);
      this.registry.ready(id, instanceId);
    });
  }
  ready(id: string, instanceId: string) {
    this.db.transaction(() => {
      for (const binding of this.registry.ready(id, instanceId)) this.queue.rebindUnsentDelivery(binding);
    });
  }
  end(id: string, instanceId: string | undefined, reason?: string, countFailure?: boolean, expectedVersion?: string) {
    this.db.transaction(() => {
      if (this.registry.end(id, instanceId, reason, countFailure, expectedVersion) && instanceId) this.queue.expire(instanceId);
    });
  }
  dispatchControl(request: { commandId: string; mode: 'PAUSE' | 'RESUME' }) {
    return this.db.transaction(() => this.db.command(this.config.ownerId, request.commandId, ['dispatch-control', request], () => {
      this.db.run('UPDATE workspaces SET dispatch_paused=? WHERE id=:ws', Number(request.mode === 'PAUSE'));
      return { commandId: request.commandId, mode: request.mode };
    }));
  }
  tick(): void {
    this.db.transaction(() => {
      for (const { connectorId, instanceId } of this.contributions.expire(Date.now())) {
        this.queue.releaseUnsent(connectorId, instanceId);
      }
      this.queue.tick();
      this.sessions.resolveKnown(16);
      this.ops.recoverUnattached(16);
    });
  }

  input(deviceId: string, input: BusinessInput, epoch: string) {
    return this.db.transaction(() => this.sessions.browserInput(this.config.ownerId, deviceId, input, epoch));
  }
  inputStatus(id: string) { return this.sessions.inputStatus(id); }
  inputContent(id: string) { return this.sessions.inputContent(id); }
  pendingInputLinks(epochs: Record<string, string>) { return this.sessions.pendingCrossLinks(epochs); }
  receiveInputLink(origin: string, link: CrossInputLink) { return this.db.transaction(() => this.sessions.receiveCrossLink(origin, link)); }
  finishInputLink(id: string, confirmed: boolean, targetEpoch: string, taskId?: string | null) {
    this.db.transaction(() => this.sessions.finishCrossLink(id, confirmed, targetEpoch, taskId));
  }
  focus(deviceId: string, id: string, focus: { focusScopeId: string | null; focusSeq: string }, epoch: string) {
    return this.db.transaction(() => this.sessions.focus(deviceId, id, focus.focusScopeId, focus.focusSeq, epoch));
  }
  pair(id: string, code: string) { return this.db.transaction(() => this.devices.pair(id, code)); }
  device(token: string) { return this.devices.authenticate(token); }

  private artifactActor(actorId: string): ArtifactActor {
    if (actorId === this.config.ownerId) return { id: actorId, owner: true };
    this.devices.capabilities(actorId);
    return { id: actorId, owner: false };
  }
  beginUpload(actorId: string, request: UploadRequest, epoch?: string) {
    return this.db.transaction(() => this.artifacts.create(this.artifactActor(actorId), request, epoch));
  }
  upload(actorId: string, id: string, epoch?: string) {
    this.db.verifyEpoch(epoch);
    return this.artifacts.upload(this.artifactActor(actorId), id);
  }
  uploadReceived(actorId: string, id: string, epoch?: string) {
    this.db.transaction(() => {
      this.db.verifyEpoch(epoch);
      this.artifacts.received(this.artifactActor(actorId), id);
    });
  }
  publish(actorId: string, id: string, request: Parameters<Artifacts['publish']>[2], epoch?: string) {
    return this.db.transaction(() => this.artifacts.publish(this.artifactActor(actorId), id, request, epoch));
  }
  artifactVersion(actorId: string, id: string) {
    const { actorId: _author, ...version } = this.artifacts.version(this.artifactActor(actorId), id);
    return version;
  }

  business(command: BusinessCommand, epoch: string, binding?: CredentialBinding, pairCodeHash?: string) {
    const validate = commandArgs[command.type];
    guard(validate, 'UNSUPPORTED_CAPABILITY', 'Business capability is unavailable');
    validate(command.args);
    return this.db.transaction(() => this.db.command(this.config.ownerId, command.commandId, ['business', command], () => ({
      commandId: command.commandId, status: 'APPLIED', ...this.applyBusiness(command, binding, pairCodeHash),
    }), epoch));
  }

  private applyBusiness(command: BusinessCommand, binding?: CredentialBinding, pairCodeHash?: string) {
    const { type, expectedVersion, args } = command;
    if (type === 'task.create') return this.tasks.create(args as Parameters<Tasks['create']>[0]);
    if (type === 'device.register') {
      guard(pairCodeHash, 'UNAVAILABLE', 'Device pairing is unavailable');
      return this.devices.register(args as Parameters<Devices['register']>[0], pairCodeHash);
    }
    if (type === 'grant.put') return this.access.put(command.targetId, expectedVersion, args as Parameters<Access['put']>[2]);
    if (type === 'connector.put') {
      const currentModel = this.config.modelBinding;
      if (currentModel && (command.targetId ?? binding?.connectorId) === currentModel.connectorId) {
        guard(args.kind === 'model' && (!args.credentialRef || args.credentialRef === currentModel.ref),
          'STATE_CONFLICT', 'Use model settings to change the managed model connection');
      }
      return this.putConnector(command, binding);
    }
    const targetId = command.targetId;
    guard(targetId, 'BAD_REQUEST', 'Command requires a targetId');
    if (type === 'input.resolve' || type === 'input.link') {
      const target = args as { workspaceId?: string; scopeId: string; taskId?: string };
      if (target.workspaceId && target.workspaceId !== this.config.workspaceId) {
        return this.sessions.queueCrossLink(targetId, { ...target, workspaceId: target.workspaceId },
          type === 'input.resolve' ? 'resolve' : 'link');
      }
    }
    switch (type) {
      case 'input.resolve':
        guard(this.sessions.input(targetId).status === 'NEEDS_TARGET', 'INVALID_TRANSITION', 'Input does not need target selection');
        return { targetId, changeSeq: this.sessions.bind(targetId, args.scopeId as string, args.taskId as string | undefined) };
      case 'input.link': return { targetId, changeSeq: this.sessions.link(targetId, args.scopeId as string, args.taskId as string | undefined) };
      case 'turn.stop': return { targetId, changeSeq: this.sessions.stopTurn(targetId) };
      case 'conversation.rename': return { targetId, changeSeq: this.sessions.mutateChat(targetId, args.title as string) };
      case 'conversation.delete': return { targetId, changeSeq: this.sessions.mutateChat(targetId) };
      case 'task.revise': return this.tasks.replace(targetId, expectedVersion, undefined, args as Parameters<Tasks['replace']>[3]);
      case 'task.rerun': return this.tasks.replace(targetId, expectedVersion, args.revisionNo as string);
      case 'task.pause':
      case 'task.resume':
      case 'task.cancel': return this.tasks.control(targetId, expectedVersion, args.runId as string, type.slice(5));
      case 'task.rename':
      case 'task.archive':
      case 'task.unarchive': return this.tasks.metadata(targetId, expectedVersion, type.slice(5), args.title as string | undefined);
      case 'task.accept': return this.tasks.accept(targetId, expectedVersion, args.runId as string, args.artifactVersionIds as string[]);
      case 'approval.approve':
      case 'approval.reject': return this.access.decide(targetId, type === 'approval.approve', args.operationId as string, args.paramsDigest as string);
      case 'grant.revoke': return this.access.revoke(targetId, expectedVersion);
      case 'event.read':
      case 'event.dismiss': return this.events.disposition(targetId, type, expectedVersion);
      case 'device.revoke':
        this.queue.expire(targetId);
        return this.devices.revoke(targetId);
    }
  }

  private putConnector(command: Pick<BusinessCommand, 'args' | 'targetId' | 'expectedVersion'>, binding?: CredentialBinding) {
    const { kind, settings, credentialRef } = command.args as { kind: string; settings: Record<string, unknown>; credentialRef?: string };
    const pending: unknown[] = [settings];
    while (pending.length) {
      const value = pending.pop();
      if (!value || typeof value !== 'object') continue;
      for (const [key, nested] of Object.entries(value)) {
        guard(!/(?:apikey|token|secret|password|authorization|credential)/i.test(key.replace(/[^a-zA-Z]/g, '')),
          'BAD_REQUEST', 'Connector settings must refer to private credentials by credentialRef');
        pending.push(nested);
      }
    }
    guard(!credentialRef || binding && binding.workspaceId === this.config.workspaceId &&
      (!command.targetId || command.targetId === binding.connectorId), 'FORBIDDEN', 'Credential reference is outside the connector scope');
    const id = command.targetId ?? binding?.connectorId ?? randomUUID();
    if (kind === 'mcp') {
      guard(!this.ops.isBashConnector(id), 'FORBIDDEN', 'Bash connector is reserved for turn tools');
      guard(!this.config.channels?.[id] && typeof settings.capability === 'string' &&
        /^[a-z][a-z0-9_.-]{0,99}$/.test(settings.capability) && !settings.capability.startsWith('gateway.') &&
        typeof settings.major === 'number' && Number.isSafeInteger(settings.major) && settings.major >= 1,
      'BAD_REQUEST', 'MCP connectors require a tool capability and contract major');
    }
    const old = this.db.get<{ version: number; credential_ref: string | null; kind: string; settings: string }>(
      'SELECT version, credential_ref, kind, settings FROM connectors WHERE workspace_id=:ws AND id=?', id);
    if (command.targetId || old) {
      guard(old && command.expectedVersion === String(old.version), 'STATE_CONFLICT', 'Connector version has changed', old && String(old.version));
    }
    if (old?.kind === 'mcp') {
      guard(kind === 'mcp' && digest(settings) === digest(parse(old.settings)) &&
        (credentialRef === undefined || credentialRef === old.credential_ref), 'STATE_CONFLICT',
      'Register another MCP connection to change its capability, service settings or credential binding.', String(old.version));
    }
    const next = (old?.version ?? 0) + 1;
    this.db.run(`INSERT INTO connectors VALUES(:ws, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id,id) DO UPDATE SET
      kind=excluded.kind, settings=excluded.settings, credential_ref=excluded.credential_ref, version=excluded.version`,
    id, kind, json(settings), credentialRef ?? old?.credential_ref ?? null, next);
    const previousWorker = this.contributions.clearHealth(id);
    if (previousWorker) this.queue.releaseUnsent(id, previousWorker);
    return { targetId: id, version: String(next),
      changeSeq: this.db.change('access.changed', id, { kind: 'connector', credentialState: credentialRef ?? old?.credential_ref ? 'CONFIGURED' : 'ABSENT' },
        undefined, String(next)) };
  }

  authorizeCredential(worker: WorkerIdentity, request: CredentialRequest, binding: CredentialBinding, deadlineAt: number): void {
    guard(deadlineAt > Date.now(), 'UNAVAILABLE', 'Credential request deadline has passed');
    const extension = this.registry.effective(worker, true);
    guard(binding.workspaceId === this.config.workspaceId && binding.connectorId === request.connectorId &&
      binding.extensionId === extension.id && extension.manifest.permissions.includes('credential.use'), 'FORBIDDEN', 'Credential is outside the extension scope');
    const registered = this.db.get<{ credential_ref: string | null }>('SELECT credential_ref FROM connectors WHERE workspace_id=:ws AND id=?',
      request.connectorId);
    guard(registered?.credential_ref === request.credentialRef, 'FORBIDDEN', 'Credential reference has not been registered with this connector');
    if (!request.attempt) {
      const channelIntake = this.config.channels?.[request.connectorId]?.extensionId === extension.id &&
        extension.manifest.permissions.includes('gateway.intake');
      const mcpConnection = extension.manifest.permissions.includes('connector.connect') &&
        this.contributions.boundTo(worker.id).some(item => item.connectorId === request.connectorId);
      guard(channelIntake || mcpConnection, 'FORBIDDEN', 'Credential access needs active work or an assigned connection');
      return;
    }
    const { work } = this.queue.effective(worker, { ...request.attempt, commandId: request.attempt.attemptId });
    guard(work.credential_connector_id === request.connectorId, 'FORBIDDEN', 'Credential cannot be used for this attempt');
  }

  agentContext(worker: WorkerIdentity, lease: LeaseRef) {
    return this.sessions.agentContext(this.agentTurn(worker, lease).id);
  }

  agentCredential(worker: WorkerIdentity, lease: LeaseRef) {
    const turn = this.agentTurn(worker, lease);
    const connectorId = must(turn.credential_connector_id ?? this.config.modelConnectorId);
    guard(!this.config.modelBinding || connectorId === this.config.modelConnectorId, 'MODEL_CONFIGURATION_CHANGED',
      'This reply belongs to a previous model configuration');
    const connector = this.db.get<{ credential_ref: string | null }>(
      'SELECT credential_ref FROM connectors WHERE workspace_id=:ws AND id=?', connectorId);
    guard(connector?.credential_ref, 'FORBIDDEN', 'Model credential is not registered with the connector');
    return { connectorId, credentialRef: connector.credential_ref };
  }

  modelConnector() {
    const id = this.config.modelConnectorId;
    if (!id) return;
    return this.db.get<{ kind: string; version: string; settings: string; credentialRef: string | null }>(
      'SELECT kind, CAST(version AS TEXT) AS version, settings, credential_ref AS credentialRef FROM connectors WHERE workspace_id=:ws AND id=?', id);
  }

  externalAgentConfigured() {
    return this.externalAgentCapabilities().size > 0;
  }

  private externalAgentCapabilities() {
    return new Set(this.registry.list().filter(extension => extension.desiredEnabled).flatMap(extension =>
      extension.manifest.provides.filter(item => item.major === 1 && agentCapabilities.includes(item.capability)).map(item => item.capability)));
  }

  agentTool(worker: WorkerIdentity, lease: LeaseRef, call: ToolCall) {
    return this.db.transaction(() => this.db.command(worker.id, lease.commandId, ['agent.tool', lease, call], () => {
      const turn = this.agentTurn(worker, lease);
      const bash = this.config.agent!.bash;
      guard(bash && call.name === 'bash', 'FORBIDDEN', 'Bash is not configured');
      const { connectorId, targets } = bash;
      const resourceKey = call.args.target;
      guard(typeof resourceKey === 'string' && targets.includes(resourceKey), 'FORBIDDEN', 'Bash target is outside this workspace');
      if (Buffer.byteLength(json(call.args)) > 24 * 1024) return { kind: 'rejected', code: 'TOOL_INPUT_TOO_LARGE' } as const;
      return this.ops.registerTurnTool(turn, bashCapability, {
        kind: 'TURN_TOOL', turnId: turn.id, callRef: call.callRef, connectorId, action: bashAction, params: call.args, resourceKey,
      });
    }));
  }

  agentToolStatus(worker: WorkerIdentity, lease: LeaseRef, workId: string) {
    return this.ops.turnToolStatus(this.agentTurn(worker, lease), workId);
  }

  private agentTurn(worker: WorkerIdentity, lease: LeaseRef) {
    const { work, attempt } = this.queue.effective(worker, lease);
    guard(this.config.agent && worker.kind === 'agent' && worker.id === agentProvider &&
      work.kind === 'REPLY' && attempt.purpose === 'EXECUTE', 'FORBIDDEN', 'An active Agent turn is required');
    return work;
  }

  ingress(connectorId: string, request: ReturnType<typeof validateIngress>) {
    return this.db.transaction(() => {
      guard(!this.ops.isBashConnector(connectorId), 'FORBIDDEN', 'Bash connector is reserved for turn tools');
      if (request.kind === 'observations') return this.events.observe(connectorId, request.observations);
      const { kind: _kind, ...receipt } = request;
      return this.ops.receipt({ ...receipt, connectorId });
    });
  }

  hostCall(worker: WorkerIdentity, method: HostMethod, input: unknown, deadlineAt?: number): unknown {
    const result = this.db.transaction(() => {
      guard(deadlineAt === undefined || deadlineAt > Date.now(), 'UNAVAILABLE', 'Request deadline has passed');
      const routes: Route[] = [];
      let maxConcurrent = 4;
      let connectors = Object.keys(this.config.channels ?? {});
      let toolConnectors: string[] = [];
      let actor = worker.id;
      if (worker.kind === 'agent') {
        guard(this.config.agent && worker.id === agentProvider &&
          ['work.claim', 'work.renew', 'work.report', 'turn.chunk'].includes(method), 'FORBIDDEN', 'Invalid Agent port');
        maxConcurrent = 1;
        connectors = [];
        if (method === 'work.claim') {
          for (const capability of agentCapabilities) {
            if (this.config.providers?.[`${capability}@1`] === agentProvider) {
              routes.push({ capability, major: 1, providerId: agentProvider, providerVersion: '1',
                providerDigest: 'builtin-agent', bindingGeneration: '1', schemaId: '' });
            }
          }
        }
      } else if (worker.kind === 'instance') {
        const extension = this.registry.effective(worker, requiresReadyInstance(method));
        const permission = ({
          'credential.read': 'credential.use',
          'gateway.admit': 'gateway.intake', 'gateway.checkpoint': 'gateway.intake', 'gateway.advanceCheckpoint': 'gateway.intake',
          'gateway.authorizeDispatch': 'gateway.dispatch', 'gateway.reportDelivery': 'operation.report',
          'work.claim': 'work.claim', 'work.renew': 'work.claim', 'work.report': 'work.report',
          'work.prepareOperation': 'tool.invoke.authorized', 'work.authorizeDispatch': 'tool.invoke.authorized',
          'work.receipt': 'operation.report', 'turn.chunk': 'work.report',
          'context.read': 'context.read', 'connection.list': 'connector.connect', 'connection.report': 'connector.connect',
        } satisfies Record<HostMethod, string>)[method];
        guard(extension.manifest.permissions.includes(permission), 'FORBIDDEN', 'Host port is outside the extension permission set');
        if (method === 'context.read') return this.readContext(worker, input as ContextRequest);
        if (method === 'connection.list') return this.contributions.assigned(worker.id, (input as ConnectionQuery).after);
        if (method === 'connection.report') {
          const report = input as ConnectionHealth;
          const { expiresAt, expiredInstanceId } = this.contributions.report(worker.id, report);
          const released = expiredInstanceId ?? (report.status === 'UNAVAILABLE' ? worker.id : undefined);
          if (released) this.queue.releaseUnsent(report.connectorId, released);
          return { expiresAt };
        }
        connectors = connectors.filter(connector => this.config.channels?.[connector].extensionId === extension.id);
        actor = extension.id;
        maxConcurrent = extension.manifest.limits.maxConcurrent;
        if (method === 'work.claim') routes.push(...this.db.all<Route>(`SELECT capability, major, extension_id AS providerId,
          provider_version AS providerVersion, provider_digest AS providerDigest, schema_id AS schemaId,
          CAST(generation AS TEXT) AS bindingGeneration FROM capability_bindings
          WHERE workspace_id=:ws AND instance_id=? AND active=1`, worker.id));
      } else {
        const capabilities = this.devices.capabilities(worker.id);
        guard(!method.startsWith('gateway.') && !method.startsWith('connection.') && method !== 'context.read',
          'FORBIDDEN', 'Host port requires an active extension instance');
        connectors = connectors.filter(connector => capabilities.some(route => route.capability === `connector.${connector}`));
        if (capabilities.some(route => route.capability === bashCapability && route.major === 1)) {
          toolConnectors = capabilities
            .filter(route => route.capability.startsWith('connector.') && route.major === 1)
            .map(route => route.capability.slice('connector.'.length)).filter(id => this.ops.isBashConnector(id));
        }
        const connectorCapabilities = connectors.concat(toolConnectors).map(id => `connector.${id}`);
        for (const capability of capabilities) {
          if ((this.config.agent && this.config.providers?.[`${capability.capability}@${capability.major}`] === agentProvider) ||
            connectorCapabilities.includes(capability.capability)) continue;
          if (!capability.capability.startsWith('gateway.delivery.')) routes.push({ ...capability,
            providerId: worker.id, providerVersion: 'device', providerDigest: 'device', bindingGeneration: '1', schemaId: '' });
        }
      }
      return this.invoke(worker, method, input, connectors, toolConnectors, routes, maxConcurrent, actor);
    });
    if (method === 'gateway.authorizeDispatch' || method === 'work.authorizeDispatch') {
      const operation = result as DispatchResult | OperationDispatch;
      const allowed = 'kind' in operation ? operation.kind === 'permitted' : operation.permitted;
      const request = input as DeliveryClaim;
      if (allowed && (!this.queue.leaseStillValid(request.attemptId) || !this.ops.permissionStillValid(request.operationId) ||
        deadlineAt !== undefined && deadlineAt <= Date.now())) {
        if ('kind' in operation && operation.kind === 'permitted') return { kind: 'authorization-unknown', operationId: operation.permit.operationId };
        const { params: _params, ...status } = operation as OperationDispatch;
        return { ...status, permitted: false };
      }
    }
    return result;
  }

  private invoke(worker: WorkerIdentity, method: HostMethod, input: unknown, connectors: string[], toolConnectors: string[],
    routes: Route[], maxConcurrent: number, actor: string) {
    const checkConnector = (id: string) => guard(connectors.includes(id), 'FORBIDDEN', 'Connector is outside the worker scope');
    const operationConnectors = connectors.concat(toolConnectors);
    switch (method) {
      case 'credential.read': throw new Error('Private credentials are returned by the supervising transport');
      case 'gateway.admit': {
        const request = input as VerifiedInput;
        const { connectorId } = request.replyRoute;
        checkConnector(connectorId);
        guard(!this.ops.isBashConnector(connectorId), 'FORBIDDEN', 'Bash connector is reserved for turn tools');
        const participants = this.config.channels?.[connectorId].participants;
        const principal = participants && Object.hasOwn(participants, request.participantRef) ? participants[request.participantRef] : undefined;
        guard(principal === this.config.ownerId, 'FORBIDDEN', 'Participant has no workspace intake scope');
        return this.sessions.channelInput(principal, request);
      }
      case 'gateway.checkpoint': {
        const request = input as HostCalls['gateway.checkpoint']['request'];
        checkConnector(request.connectorId);
        return this.events.checkpoint(request);
      }
      case 'gateway.advanceCheckpoint': {
        const request = input as AdvanceCheckpoint;
        checkConnector(request.connectorId);
        return this.events.advance(actor, request);
      }
      case 'gateway.authorizeDispatch': {
        const request = input as HostCalls['gateway.authorizeDispatch']['request'];
        if (request.connectorId) checkConnector(request.connectorId);
        return this.ops.gatewayDispatch(worker, request);
      }
      case 'gateway.reportDelivery': {
        const request = input as DeliveryReport;
        return this.db.command(worker.id, request.commandId, [method, input], () => this.ops.deliveryReceipt(worker, request, connectors));
      }
      case 'work.claim': {
        const mcp = worker.kind === 'instance' ? this.contributions.boundTo(worker.id).filter(item => item.healthy) : [];
        return this.queue.claim(worker, (input as { commandId: string }).commandId, routes,
          route => [...operationConnectors, ...mcp.filter(item => item.capability === route.capability && item.major === route.major)
            .map(item => item.connectorId)], toolConnectors, maxConcurrent);
      }
      case 'work.renew': return this.queue.renew(worker, input as LeaseRef);
      case 'work.report': return this.report(worker, input as WorkReport);
      case 'work.prepareOperation': {
        const request = input as PrepareOperation;
        guard(request.expectedResourceVersion === undefined, 'UNSUPPORTED_CAPABILITY', 'Connector has no resource version contract');
        return this.ops.prepare(worker, request, work => operationConnectors.includes(request.connectorId) ||
          worker.kind === 'instance' && this.contributions.boundTo(worker.id).some(item =>
            item.connectorId === request.connectorId && item.capability === work.capability && item.major === work.contract_major));
      }
      case 'work.authorizeDispatch': return this.ops.dispatch(worker, input as DeliveryClaim, false, work =>
        !work.connector_id || operationConnectors.includes(work.connector_id) || worker.kind === 'instance' &&
        this.contributions.boundTo(worker.id).some(item => item.connectorId === work.connector_id &&
          item.capability === work.capability && item.major === work.contract_major && item.healthy));
      case 'work.receipt': {
        const request = input as HostCalls['work.receipt']['request'];
        return this.db.command(worker.id, request.commandId, [method, input], () =>
          this.ops.workReceipt(worker, request, {
            connector: operationConnectors.includes(request.connectorId), bash: toolConnectors.includes(request.connectorId),
          }));
      }
      case 'turn.chunk': {
        const request = input as HostCalls['turn.chunk']['request'];
        return this.db.command(worker.id, request.commandId, [method, input], () => {
          const { work } = this.queue.effective(worker, request);
          guard(work.kind === 'REPLY', 'FORBIDDEN', 'Attempt is not a turn');
          return { chunkSeq: this.sessions.chunk(work.id, request.chunkSeq, request.text) };
        });
      }
    }
  }

  private readContext(worker: WorkerIdentity, request: ContextRequest) {
    const { work, attempt } = this.queue.effective(worker, { ...request, commandId: request.attemptId });
    guard(work.scope_id && attempt.purpose === 'EXECUTE' && (work.kind === 'REPLY' || work.kind === 'PLAN'),
      'FORBIDDEN', 'Context requires an effective reply or plan attempt');
    const active = this.registry.active();
    const requested = request.extensionId ? active.filter(item => item.id === request.extensionId) : active;
    const refs = requested.flatMap(item => item.manifest.contributes?.skills ?? []);
    const sources = this.contributions.skills(active).filter(item => !request.extensionId || refs.some(ref =>
      typeof ref === 'string' ? ref === item.id : ref.id === item.id && ref.version === item.version));
    const skills = sources.slice(0, 16).map(({ file: _file, digest: _digest, ...info }) => info);
    const selected = request.skill;
    const selection = selected && sources.find(item => item.id === selected.id && item.version === selected.version);
    const tools = this.contributions.tools(requested, connectorId => Boolean(this.access.grant(connectorId, work.scope_id, 'tool.discover')));
    const context = { scopeId: work.scope_id, skills, ...tools };
    if (!requested.some(item => item.manifest.contributes?.contextBindings?.includes('scope.history'))) return { context, selection };
    const spec = parse<WorkSpec>(work.spec);
    const throughInputSeq = spec.kind === 'REPLY' ? spec.throughInputSeq : undefined;
    const throughSeq = throughInputSeq ?? this.db.header().seq;
    const { timeline } = this.sessions.snapshot(work.scope_id, maxListKey.seq, 4, throughInputSeq);
    const items = timeline.map(({ seq, kind, recordId, summary }) => ({ seq, kind, recordId, summary: summary?.slice(0, 500) ?? null }));
    return { context: { ...context, memory: { throughSeq, items } }, selection };
  }

  contextForWorker(worker: WorkerIdentity, request: ContextRequest, deadlineAt: number) {
    return this.hostCall(worker, 'context.read', request, deadlineAt) as ReturnType<Authority['readContext']>;
  }

  uiContributions(target: UiTarget, key?: { extensionId: string; contributionId: string; generation: string }) {
    if (target.slot === 'artifact.preview') {
      const version = this.artifactVersion(this.config.ownerId, target.version);
      guard(version.artifactId === target.objectId, 'NOT_FOUND', 'Artifact version belongs to a different object');
    } else {
      const task = this.tasks.get(target.objectId);
      guard(String(task.version) === target.version, 'STATE_CONFLICT', 'Task version has changed', String(task.version));
    }
    const entries = this.contributions.ui(target, (id, extensionId) => this.access.uiMountExpiresAt(id, target.objectId, extensionId));
    return key ? entries.filter(entry => entry.extensionId === key.extensionId && entry.contributionId === key.contributionId &&
      entry.generation === key.generation) : entries;
  }

  private report(worker: WorkerIdentity, report: WorkReport) {
    return this.db.command(worker.id, report.commandId, ['work.report', report], () => {
      const { work, attempt } = this.queue.effective(worker, report);
      guard(attempt.purpose !== 'RECONCILE' && work.kind !== 'DELIVERY', 'FORBIDDEN', 'This attempt requires external evidence');
      guard(!report.planRun || work.kind === 'PLAN' && report.outcome === 'SUCCEEDED',
        'STATE_CONFLICT', 'Plan submission requires a planning attempt');
      const artifactIds = [report.checkpointVersionId, ...report.outputVersionIds ?? []].filter(id => id !== undefined);
      if (artifactIds.length) {
        const owner = worker.kind === 'instance';
        if (owner) guard(this.registry.effective(worker, false).manifest.permissions.includes('artifact.read'),
          'FORBIDDEN', 'Extension has no artifact permission');
        for (const id of artifactIds) this.artifacts.version({ id: worker.id, owner }, id);
      }
      if (report.outcome === 'CHECKPOINT' || report.outcome === 'WAITING') {
        if (work.connector_id) {
          const loss = this.ops.loss(work, true, Date.now());
          if (loss === 'RECONCILE' || loss === 'RESOLVE_UNSENT') return { status: this.queue.get(work.id).state };
        }
        const wait = report.wait;
        guard(wait, 'BAD_REQUEST', 'Waiting work requires a wake condition');
        guard(['USER', 'DEVICE', 'LIMIT', 'TIMER', 'RETRY'].includes(wait.reason) &&
          (!['LIMIT', 'TIMER', 'RETRY'].includes(wait.reason) || wait.wakeAt !== undefined), 'BAD_REQUEST', 'Invalid work wake condition');
        guard(work.kind !== 'REPLY', 'INVALID_TRANSITION', 'A live turn must finish or fail');
        if (wait.deadlineAt) this.db.run('UPDATE work_items SET deadline_at=min(deadline_at, ?) WHERE workspace_id=:ws AND id=?', Date.parse(wait.deadlineAt), work.id);
        if (work.tries >= work.retry_limit) this.queue.state(work, 'FAILED');
        else this.queue.state(work, 'WAITING', { reason: wait.reason, wakeAt: wait.wakeAt ? Date.parse(wait.wakeAt) : undefined,
          result: report.result, checkpoint: report.checkpointVersionId });
        return { status: this.queue.get(work.id).state };
      }
      guard(!work.connector_id, 'INVALID_TRANSITION', 'External action must close from a verified receipt');
      if (report.outcome === 'SUCCEEDED') {
        if (!this.queue.dependenciesValid(work.id)) {
          this.queue.holdUnsent(work, 'RETRY', Date.now() + 500);
          return { status: 'WAITING' };
        }
        if (work.kind === 'PLAN') this.tasks.plan(work, outcomeContracts.plan(report.result) as PlanResult, report.planRun);
        if (work.kind === 'REPLY') {
          const reply = outcomeContracts.reply(report.result) as ReplyResult;
          if (reply.artifactVersionIds.length && worker.kind === 'instance') {
            guard(this.registry.effective(worker, false).manifest.permissions.includes('artifact.read'), 'FORBIDDEN', 'Extension has no artifact permission');
          }
          for (const id of reply.artifactVersionIds) this.artifacts.version({ id: worker.id, owner: worker.kind === 'instance' }, id);
          this.sessions.finishTurn(work.id, reply);
        }
        if (report.outputVersionIds?.length) this.db.run('UPDATE work_items SET output_refs=? WHERE workspace_id=:ws AND id=?',
          JSON.stringify(report.outputVersionIds), work.id);
        this.queue.state(work, 'SUCCEEDED', { result: report.result });
        if (work.kind === 'RESOLVE_INPUT') {
          const result = outcomeContracts.resolver(report.result) as ResolverResult;
          if (result.kind === 'task') this.tasks.create({ ...result, sourceInputId: work.id });
          else this.sessions.resolvedByWorker(work.id, result);
        }
      } else {
        this.queue.state(work, report.outcome, worker.kind === 'agent' && work.kind === 'REPLY' ? { result: report.result } : {});
        if (work.kind === 'REPLY' && report.outcome === 'CANCELLED') this.sessions.turnStatus(work.id, 'STOPPED');
        if (work.kind === 'RESOLVE_INPUT' && report.outcome === 'CANCELLED') this.sessions.needsTarget(this.sessions.input(work.id));
      }
      return { status: report.outcome };
    });
  }

  capabilities() {
    return { workerProtocol: [1], executionSdk: [1], connectorKinds: ['gateway', 'mcp'], activeConnectors: this.db.all<{ connectorId: string }>(
      `SELECT substr(capability, length('gateway.delivery.')+1) AS connectorId FROM capability_bindings
        WHERE workspace_id=:ws AND capability LIKE 'gateway.delivery.%' AND active=1`).map(row => row.connectorId),
    configuredConnectors: this.db.all(`SELECT id, kind, credential_ref AS credentialRef, CAST(version AS TEXT) AS version
      FROM connectors WHERE workspace_id=:ws ORDER BY id LIMIT 100`), mcpConnections: this.contributions.connectionStatus() };
  }

  collection(collection: Collection, key: ListKey, limit: number, filter?: string, search?: string) {
    const kind = { events: 'event', tasks: 'task', chats: 'chat' }[collection];
    const rows = this.db.all<{ sortId: string; sortSeq: string; title: string; version: string | null; archivedAt: number | null;
      sourceId: string | null }>(
      `SELECT s.id AS sortId, CAST(s.last_activity_seq AS TEXT) AS sortSeq, COALESCE(t.id,e.id,s.id) AS id, s.title, s.id AS scopeId,
      COALESCE(t.status,e.disposition,'ACTIVE') AS status, CAST(COALESCE(t.version,e.version) AS TEXT) AS version, t.archived_at AS archivedAt,
      t.origin, CAST(t.current_revision_no AS TEXT) AS revisionNo, t.current_run_id AS currentRunId, e.read_at AS readAt,
      e.connector_id AS sourceId
      FROM scopes s LEFT JOIN tasks t ON t.workspace_id=s.workspace_id AND t.home_scope_id=s.id
      LEFT JOIN events e ON e.workspace_id=s.workspace_id AND e.scope_id=s.id
      WHERE s.workspace_id=:ws AND s.kind=? AND s.deleted_at IS NULL AND (s.last_activity_seq,s.id)<(CAST(? AS INTEGER),?)
      AND (? IS NULL OR instr(lower(s.title),lower(?))>0)
      AND CASE ? WHEN 'unread' THEN e.read_at IS NULL WHEN 'pending' THEN e.disposition='PENDING'
        WHEN 'closed' THEN e.disposition IN ('HANDLED','DISMISSED','EXPIRED') WHEN 'archived' THEN t.archived_at IS NOT NULL
        WHEN 'active' THEN t.archived_at IS NULL AND t.status NOT IN ('COMPLETED','FAILED','CANCELLED')
        WHEN 'recent' THEN t.archived_at IS NULL ELSE true END ORDER BY s.last_activity_seq DESC,s.id DESC LIMIT ?`,
    kind, key.seq, key.id, search ?? null, search ?? null, filter ?? (collection === 'tasks' ? 'recent' : null), limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(({ sortId: _id, sortSeq: _seq, archivedAt, sourceId, ...row }) => ({
        ...row, archivedAt: archivedAt ? iso(archivedAt) : null, ...(sourceId ? { sourceId } : {}),
      })),
      asOfSeq: this.db.header().seq, nextKey: last && rows.length > limit ? { id: last.sortId, seq: last.sortSeq } : null,
    };
  }

  workbench(deviceId: string, viewId: string | undefined) {
    const { epoch: streamEpoch, seq: asOfSeq } = this.db.header();
    return { streamEpoch, asOfSeq, focus: viewId ? this.sessions.view(deviceId, viewId) : null,
      eventItems: this.collection('events', maxListKey, 30), taskItems: this.collection('tasks', maxListKey, 30),
      recentChats: this.collection('chats', maxListKey, 30),
      pendingInputs: this.db.all(`SELECT id AS inputId, status, CAST(received_seq AS TEXT) AS receivedSeq
        FROM inputs WHERE workspace_id=:ws AND status!='BOUND' ORDER BY received_seq DESC LIMIT 30`) };
  }

  scope(id: string, before: string, limit: number) {
    const page = this.sessions.snapshot(id, before, limit);
    const eventId = page.scope.eventId;
    if (!eventId) return page;
    const event = must(this.db.get<{ sourceId: string; occurredAt: number; payloadRef: string }>(`SELECT connector_id AS sourceId,
      occurred_at AS occurredAt, payload_ref AS payloadRef FROM events WHERE workspace_id=:ws AND id=?`, eventId));
    const relatedTasks = this.db.all(`SELECT id, home_scope_id AS scopeId, title, origin FROM tasks
      WHERE workspace_id=:ws AND origin_event_id=? ORDER BY rowid DESC LIMIT 30`, eventId);
    return { ...page, event: { ...event, occurredAt: iso(event.occurredAt) }, relatedTasks };
  }
  turnChunks(id: string, before: string, limit: number) {
    const data = this.sessions.chunks(id, before, limit);
    const operations = this.ops.forTurn(id);
    const result = data.status === 'FAILED' || data.status === 'COMPLETED' ? this.queue.get(id).result : null;
    const artifactVersionIds = data.status === 'COMPLETED' && result ? parse<ReplyResult>(result).artifactVersionIds : undefined;
    return { ...data, ...(operations.length ? { operations } : {}),
      ...(artifactVersionIds?.length ? { artifactVersionIds } : {}),
      ...(data.status === 'FAILED' && result ? { failure: parse(result) } : {}) };
  }
  taskRuns(id: string, after: number, limit: number) {
    const task = this.tasks.get(id);
    const items = this.db.all<{ position: number }>(`SELECT rowid AS position, id AS runId, CAST(revision_no AS TEXT) AS revisionNo,
      mode, status FROM runs WHERE workspace_id=:ws AND task_id=? AND rowid<? ORDER BY rowid DESC LIMIT ?`, id, after, limit + 1);
    return { task: { id, homeScopeId: task.home_scope_id, origin: task.origin, title: task.title, revisionNo: String(task.current_revision_no),
      currentRunId: task.current_run_id, status: task.status, version: String(task.version), archivedAt: task.archived_at ? iso(task.archived_at) : null },
    ...this.positionPage(items, limit) };
  }
  runTrace(id: string, after: number, limit: number) {
    const run = must(this.db.get(`SELECT id, task_id AS taskId, CAST(revision_no AS TEXT) AS revisionNo, mode, status
      FROM runs WHERE workspace_id=:ws AND id=?`, id));
    const items = this.db.all<{ position: number; payload: string; createdAt: number; outputRefs: string | null }>(
      `SELECT e.seq AS position, CAST(e.seq AS TEXT) AS seq, e.work_id AS stepId, e.operation_id AS operationId,
      e.kind, e.actor, e.payload, e.created_at AS createdAt, json_extract(w.spec, '$.key') AS stepKey,
      CASE WHEN e.kind='work.changed' AND json_extract(e.payload, '$.state')='SUCCEEDED' THEN w.output_refs END AS outputRefs
      FROM execution_entries e LEFT JOIN work_items w ON w.workspace_id=e.workspace_id AND w.id=e.work_id
      WHERE e.workspace_id=:ws AND e.run_id=? AND e.seq<? ORDER BY e.seq DESC LIMIT ?`, id, after, limit + 1);
    const { items: page, ...cursor } = this.positionPage(items, limit);
    return { run, ...cursor, items: page.map(({ payload, createdAt, outputRefs, ...row }) => ({
      ...row, data: parse(payload), createdAt: iso(createdAt),
      ...(outputRefs && outputRefs !== '[]' ? { outputVersionIds: parse<string[]>(outputRefs) } : {}),
    })) };
  }
  runExecution(id: string, after: number, limit: number) {
    const run = must(this.db.get<ExecutionPage['run'] & { mode: ExecutionPage['mode'] }>(
      'SELECT id AS runId, task_id AS taskId, CAST(revision_no AS TEXT) AS revisionNo, mode FROM runs WHERE workspace_id=:ws AND id=?', id));
    const rows = this.db.all<{ position: number; stepId: string; state: StepState | 'RECONCILE'; wakeAt: number; deadlineAt: number;
      reason: Wait['reason'] | null; checkpoint: string | null; operationId: string | null; operationStatus: OperationState;
      dispatchGeneration: string; externalRef: string | null; approvalId: string | null }>(
      `SELECT w.rowid AS position, w.id AS stepId, w.state, w.wake_at AS wakeAt, w.deadline_at AS deadlineAt,
      w.wait_reason AS reason, w.checkpoint_version_id AS checkpoint, o.id AS operationId, o.status AS operationStatus,
      CAST(o.dispatch_generation AS TEXT) AS dispatchGeneration, o.external_ref AS externalRef, a.id AS approvalId
      FROM work_items w LEFT JOIN operations o ON o.workspace_id=w.workspace_id AND o.work_id=w.id
      LEFT JOIN approvals a ON a.workspace_id=o.workspace_id AND a.operation_id=o.id AND w.wait_reason='APPROVAL'
      WHERE w.workspace_id=:ws AND w.run_id=? AND w.kind='STEP' AND w.rowid<? ORDER BY w.rowid DESC LIMIT ?`, id, after, limit + 1);
    const { items, ...page } = this.positionPage(rows, limit);
    const { mode, ...ref } = run;
    return { ...page, mode, run: ref, items: items.map((row): ExecutionPage['items'][number] => ({
      stepId: row.stepId, state: row.state === 'RECONCILE' ? 'WAITING' : row.state,
      checkpointVersionId: row.checkpoint ?? undefined,
      wait: row.reason && (row.state === 'RECONCILE' || row.state === 'WAITING') ? {
        reason: row.reason,
        wakeAt: ['TIMER', 'RETRY', 'LIMIT', 'EXTERNAL', 'RECONCILE'].includes(row.reason) ? iso(row.wakeAt) : undefined,
        deadlineAt: row.state === 'WAITING' ? iso(row.deadlineAt) : undefined,
        refId: row.reason === 'APPROVAL' ? row.approvalId ?? undefined :
          row.state === 'RECONCILE' ? row.operationId ?? undefined : undefined,
      } : undefined,
      operation: row.operationId ? { operationId: row.operationId, status: row.operationStatus,
        dispatchGeneration: row.dispatchGeneration, externalRef: row.externalRef ?? undefined } : undefined,
    })) };
  }
  private positionPage<T extends { position: number }>(items: T[], limit: number) {
    const page = items.slice(0, limit);
    return { items: page.map(({ position: _position, ...item }) => item), asOfSeq: this.db.header().seq,
      nextPosition: items.length > limit ? page.at(-1)!.position : null };
  }
  changes(epoch: string, after: string, limit: number) {
    const header = this.db.header();
    guard(epoch === header.epoch && BigInt(after) >= BigInt(header.minSeq), 'CURSOR_GONE', 'Change cursor needs a new snapshot');
    guard(BigInt(after) <= BigInt(header.seq), 'BAD_REQUEST', 'Change cursor is ahead of the workspace');
    return this.db.changes(after, limit);
  }
}
