import { randomUUID } from 'node:crypto';
import type { WorkerExecution } from '@personal-agent/execution-sdk';
import { ProtocolError } from '@personal-agent/protocol';
import type { Capability, DispatchResult, HostCalls, HostMethod, IntakeResult, WorkSpec } from '@personal-agent/protocol';

export { checkExtensionManifest, ProtocolError, replyResourceScope, validateManifest } from '@personal-agent/protocol';
export type {
  AdvanceCheckpoint, AssignedConnection, Capability, Checkpoint, CheckpointKey, ConnectionHealth, ConnectionQuery, ContextRequest, ContributionContext,
  CredentialRequest, DeliveryClaim, DeliveryEvidence, DeliveryPermit, DeliveryReport, DispatchResult, ExternalReceipt,
  HostCalls, HostMethod, IntakeResult, LeaseRef, Manifest, OperationDispatch, OperationPrepared, PlanResult,
  PrepareOperation, Ref, ReplyRoute, ReplyResult, ResolverResult, SkillInfo, SkillReference, UiContribution,
  ToolDescription, UiMount, UiSlot, UiTarget, VerifiedInput, WorkClaim, WorkReport, WorkSpec,
} from '@personal-agent/protocol';

export type HostTransport = <Method extends HostMethod>(
  method: Method, request: HostCalls[Method]['request'], signal?: AbortSignal,
) => Promise<HostCalls[Method]['response']>;

export function createHostClient(call: HostTransport) {
  return {
    credentials: {
      read: (input: HostCalls['credential.read']['request'], signal?: AbortSignal) => call('credential.read', input, signal),
    },
    gateway: {
      async admit(input: HostCalls['gateway.admit']['request'], signal?: AbortSignal): Promise<IntakeResult> {
        if (signal?.aborted) return { kind: 'unavailable' };
        try {
          return await call('gateway.admit', input, signal);
        } catch (error) {
          if (error instanceof ProtocolError) {
            if (error.code === 'UNAVAILABLE' || error.code === 'RATE_LIMITED') {
              return { kind: 'unavailable', retryAfterMs: error.retryAfterMs };
            }
            if (['BAD_REQUEST', 'FORBIDDEN', 'NOT_FOUND', 'IDEMPOTENCY_CONFLICT', 'RECOVERY_REQUIRED'].includes(error.code)) {
              return { kind: 'rejected', code: error.code };
            }
          }
          return { kind: 'unknown' };
        }
      },
      async authorizeDispatch(input: HostCalls['gateway.authorizeDispatch']['request'], signal?: AbortSignal): Promise<DispatchResult> {
        if (signal?.aborted) return { kind: 'not-permitted', reason: 'CANCELLED' };
        try {
          return await call('gateway.authorizeDispatch', input, signal);
        } catch (error) {
          if (error instanceof ProtocolError && ['BAD_REQUEST', 'FORBIDDEN', 'LEASE_STALE', 'NOT_FOUND',
            'STATE_CONFLICT', 'OPERATION_CONFLICT', 'UNSUPPORTED_CAPABILITY'].includes(error.code)) {
            return { kind: 'not-permitted', reason: error.code };
          }
          return { kind: 'authorization-unknown', operationId: input.operationId };
        }
      },
      reportDelivery: (report: HostCalls['gateway.reportDelivery']['request'], signal?: AbortSignal) => call('gateway.reportDelivery', report, signal),
      checkpoint: (key: HostCalls['gateway.checkpoint']['request'], signal?: AbortSignal) => call('gateway.checkpoint', key, signal),
      advanceCheckpoint: (update: HostCalls['gateway.advanceCheckpoint']['request'], signal?: AbortSignal) => call('gateway.advanceCheckpoint', update, signal),
    },
    work: {
      claim: (commandId = randomUUID() as string, signal?: AbortSignal) => call('work.claim', { commandId }, signal),
      renew: (lease: HostCalls['work.renew']['request'], signal?: AbortSignal) => call('work.renew', lease, signal),
      report: (report: HostCalls['work.report']['request'], signal?: AbortSignal) => call('work.report', report, signal),
      prepareOperation: (input: HostCalls['work.prepareOperation']['request'], signal?: AbortSignal) => call('work.prepareOperation', input, signal),
      authorizeDispatch: (input: HostCalls['work.authorizeDispatch']['request'], signal?: AbortSignal) => call('work.authorizeDispatch', input, signal),
      receipt: (receipt: HostCalls['work.receipt']['request'], signal?: AbortSignal) => call('work.receipt', receipt, signal),
    },
    turn: {
      chunk: (part: HostCalls['turn.chunk']['request'], signal?: AbortSignal) => call('turn.chunk', part, signal),
    },
    context: {
      read: (input: HostCalls['context.read']['request'], signal?: AbortSignal) => call('context.read', input, signal),
    },
    connections: {
      list: (input: HostCalls['connection.list']['request'] = {}, signal?: AbortSignal) => call('connection.list', input, signal),
      report: (input: HostCalls['connection.report']['request'], signal?: AbortSignal) => call('connection.report', input, signal),
    },
  };
}

export type HostClient = ReturnType<typeof createHostClient>;

export type ExtensionContext = Readonly<{
  host: HostClient;
  execution?: WorkerExecution<WorkSpec>;
  signal: AbortSignal;
  unavailableOptional: readonly string[];
}>;

export interface Extension {
  readonly provides: readonly Capability[];
  prepare?(signal: AbortSignal): Promise<void> | void;
  start(context: ExtensionContext): Promise<void> | void;
  stop?(): Promise<void> | void;
}

export const defineExtension = (extension: Extension): Extension => extension;
