import type { UiSlot } from './generated.js';

export type Ref = Readonly<{ kind: string; id: string; versionId?: string }>;

export type ReplyRoute = Readonly<{
  connectorId: string;
  conversationRef: string;
  threadRef?: string;
  replyToRef?: string;
}>;

export function replyResourceScope(route: Pick<ReplyRoute, 'conversationRef' | 'threadRef'>): string {
  return JSON.stringify([route.conversationRef, route.threadRef ?? null]);
}

export type VerifiedInput = Readonly<{
  participantRef: string;
  sourceMessageKey: string;
  replyRoute: ReplyRoute;
  text: string;
  refs: readonly Ref[];
}>;

export type IntakeResult =
  | { kind: 'committed'; inputId: string; receivedSeq: string }
  | { kind: 'duplicate'; inputId: string; receivedSeq: string }
  | { kind: 'rejected'; code: string }
  | { kind: 'unavailable'; retryAfterMs?: number }
  | { kind: 'unknown' };

export type DeliveryClaim = Readonly<{ operationId: string; attemptId: string; leaseToken: string; commandId: string }>;
export type DeliveryPermit = Readonly<{
  operationId: string;
  dispatchGeneration: string;
  target: ReplyRoute;
  payload: Readonly<{ text: string; artifactVersionIds: readonly string[] }>;
}>;

export type DispatchResult =
  | { kind: 'permitted'; permit: DeliveryPermit }
  | { kind: 'not-permitted'; reason: string }
  | { kind: 'authorization-unknown'; operationId: string };

export type DeliveryEvidence =
  | { kind: 'accepted'; evidenceRef: string; platformMessageId?: string }
  | { kind: 'not-sent'; code: string; retryable: boolean }
  | { kind: 'unknown'; reason: string };

export type DeliveryReport = Readonly<{
  commandId: string;
  operationId: string;
  dispatchGeneration: string;
  receiptKey: string;
  evidence: DeliveryEvidence;
  reconciliation?: ReconcileRef;
}>;

export type LeaseRef = Readonly<{ attemptId: string; leaseToken: string; commandId: string }>;
export type ReconcileRef = Pick<LeaseRef, 'attemptId' | 'leaseToken'>;
export type ToolDescription = { action: string; description?: string; inputSchema: { type: 'object'; [key: string]: unknown } };
export type ConnectionHealth = Readonly<{
  connectorId: string; version: string; status: 'READY' | 'UNAVAILABLE'; tools?: readonly ToolDescription[];
}>;
export type ConnectionQuery = { after?: string };
export type AssignedConnection = {
  connectorId: string; version: string; capability: string; major: number; settings: Record<string, unknown>; credentialRef?: string;
};
export type ContextRequest = ReconcileRef & { extensionId?: string; skill?: { id: string; version: string } };
export type SkillInfo = { id: string; version: string; extensionId: string; description?: string };
export type ContributionContext = {
  scopeId: string;
  skills: SkillInfo[];
  selectedSkill?: SkillInfo & { markdown: string; directory?: string };
  memory?: { throughSeq: string; items: { seq: string; kind: string; recordId: string; summary: string | null }[] };
  tools: (ToolDescription & { connectorId: string; capability: string; major: number })[];
  toolsTruncated?: true;
};
export type UiTarget = { slot: UiSlot; objectId: string; version: string };
export type UiMount = UiTarget & { extensionId: string; contributionId: string; generation: string; expiresAt: string; src: string };
export type CredentialRequest = Readonly<{ connectorId: string; credentialRef: string; attempt?: ReconcileRef }>;
export type ExternalReceipt = Readonly<{
  commandId: string;
  connectorId: string;
  receiptKey: string;
  dispatchGeneration?: string;
  externalRef?: string;
  externalSequence?: string;
  evidenceRef: string;
  outcome?: 'SUCCEEDED' | 'FAILED' | 'WAITING_EXTERNAL' | 'UNKNOWN' | 'UNSUPPORTED';
  effect?: 'NONE' | 'APPLIED' | 'PARTIAL' | 'UNKNOWN';
  reconciliation?: ReconcileRef;
}>;

export type WaitReason = 'USER' | 'APPROVAL' | 'EXTERNAL' | 'RECONCILE' | 'DEVICE' | 'LIMIT' | 'TIMER' | 'RETRY';
export type PlanRun = { taskId: string; runId: string; revisionNo: string };
export type WorkReport = LeaseRef & {
  outcome: 'CHECKPOINT' | 'WAITING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  checkpointVersionId?: string;
  outputVersionIds?: readonly string[];
  result?: unknown;
  planRun?: PlanRun;
  wait?: { reason: WaitReason; wakeAt?: string; deadlineAt?: string; refId?: string };
};

export type WorkSpec =
  | { kind: 'RESOLVE_INPUT'; inputId: string; text: string; refs: readonly Ref[]; anchorScopeId?: string }
  | { kind: 'REPLY'; turnId: string; scopeId: string; inputId: string; text: string; throughInputSeq: string; lastChunkSeq: string }
  | { kind: 'DELIVERY'; connectorId: string; notificationId: string }
  | { kind: 'PLAN'; taskId: string; runId: string; revisionNo: string; objective: string; inputRefs: readonly Ref[]; constraints: readonly string[]; acceptance: Acceptance }
  | { kind: 'TURN_TOOL'; turnId: string; callRef: string; action: string; connectorId: string; params: unknown; resourceKey: string }
  | { kind: 'STEP'; action: string; connectorId?: string; params?: unknown; resourceKey?: string; taskId: string; runId: string; revisionNo: string };

export type WorkClaim = Omit<LeaseRef, 'commandId'> & {
  workId: string;
  work: WorkSpec;
  purpose: 'EXECUTE' | 'CONTROL' | 'RECONCILE';
  generation: string;
  expiresAt: string;
  checkpointVersionId?: string;
  credentialConnectorId?: string;
  existingOperation?: { operationId: string; status: string; dispatchGeneration: string; externalRef?: string;
    target?: ReplyRoute; paramsDigest?: string };
};

export type CheckpointKey = Readonly<{ connectorId: string; streamKey: string }>;
export type Checkpoint = { cursor: string; version: string; updatedAt: string };
export type AdvanceCheckpoint = CheckpointKey & { cursor: string; expectedVersion: string; commandId: string };

export type PrepareOperation = LeaseRef & {
  connectorId: string;
  actionKind: string;
  params: unknown;
  expectedResourceVersion?: string;
  operationSnapshot?: true;
};
export type OperationPrepared = { operationId: string; paramsDigest: string; status: string; approvalId?: string;
  dispatchGeneration?: string; externalRef?: string };
export type WorkReceipt = ExternalReceipt & { operationId: string; notSent?: { dispatchAttempt?: ReconcileRef } };
export type OperationDispatch = { permitted: boolean; operationId: string; dispatchGeneration: string; status: string; params?: unknown };
export type ResolverResult = { kind: 'chat' } | { kind: 'scope'; scopeId: string } | { kind: 'needs_target' } |
  { kind: 'task'; title: string; objective: string; inputRefs: readonly Ref[]; constraints: string[]; acceptance: Acceptance };
export type ReplyResult = { text: string; artifactVersionIds: readonly string[] };
export type Acceptance = { criteria: string[]; outputs: { key: string; kind: 'artifact' | 'receipt' | 'message'; required: boolean }[]; reviewRequired: boolean };
export type PlanResult = { steps: {
  key: string; capability: string; major: number; action: string; connectorId?: string; resourceKey?: string;
  params?: unknown; dependsOn: readonly string[]; outputKeys: readonly string[]; required: boolean; retryLimit: number;
}[] };

export interface HostCalls {
  'credential.read': { request: CredentialRequest; response: { apiKey: string } };
  'gateway.admit': { request: VerifiedInput; response: IntakeResult };
  'gateway.authorizeDispatch': { request: DeliveryClaim & { connectorId?: string }; response: DispatchResult };
  'gateway.reportDelivery': { request: DeliveryReport; response: { status: string } };
  'gateway.checkpoint': { request: CheckpointKey; response: Checkpoint | null };
  'gateway.advanceCheckpoint': { request: AdvanceCheckpoint; response: Checkpoint };
  'work.claim': { request: { commandId: string }; response: WorkClaim | null };
  'work.renew': { request: LeaseRef; response: { expiresAt: string } };
  'work.report': { request: WorkReport; response: { status: string } };
  'work.prepareOperation': { request: PrepareOperation; response: OperationPrepared };
  'work.authorizeDispatch': { request: DeliveryClaim; response: OperationDispatch };
  'work.receipt': { request: WorkReceipt; response: { status: string } };
  'turn.chunk': { request: LeaseRef & { chunkSeq: string; text: string }; response: { chunkSeq: string } };
  'context.read': { request: ContextRequest; response: ContributionContext };
  'connection.list': { request: ConnectionQuery; response: { items: AssignedConnection[]; nextAfter?: string } };
  'connection.report': { request: ConnectionHealth; response: { expiresAt: string } };
}

export type HostMethod = keyof HostCalls;
