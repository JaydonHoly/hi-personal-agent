export type RunRef = Readonly<{ taskId: string; runId: string; revisionNo: string }>;
export type Command = Readonly<{ commandId: string }>;
export type Lease = Readonly<{ attemptId: string; leaseToken: string }>;

export type PlanStep = Readonly<{
  key: string;
  capability: string;
  major: number;
  action: string;
  connectorId?: string;
  resourceKey?: string;
  params?: unknown;
  dependsOn: readonly string[];
  outputKeys: readonly string[];
  required: boolean;
  retryLimit: number;
}>;

export type ExecutionPlan = Readonly<{ run: RunRef; steps: readonly PlanStep[] }>;
export type Purpose = 'EXECUTE' | 'CONTROL' | 'RECONCILE';
export type StepState = 'BLOCKED' | 'READY' | 'RUNNING' | 'WAITING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
export type OperationState = 'PREPARED' | 'DISPATCHED' | 'WAIT_EXTERNAL' | 'RECONCILE' | 'RESOLVED';
export type TerminalOutcome = 'SUCCEEDED' | 'FAILED' | 'UNSUPPORTED';
export type KnownEffect = 'NONE' | 'APPLIED' | 'PARTIAL';

export type OperationRef = Readonly<{
  operationId: string;
  status: OperationState;
  dispatchGeneration: string;
  externalRef?: string;
}>;

export type Claim<Spec> = Lease & Readonly<{
  workId: string;
  run?: RunRef;
  stepId?: string;
  spec: Spec;
  purpose: Purpose;
  generation: string;
  expiresAt: string;
  checkpointVersionId?: string;
  existingOperation?: OperationRef;
}>;

export type Wait = Readonly<{
  reason: 'USER' | 'APPROVAL' | 'EXTERNAL' | 'RECONCILE' | 'DEVICE' | 'LIMIT' | 'TIMER' | 'RETRY';
  wakeAt?: string;
  deadlineAt?: string;
  refId?: string;
}>;

export type Report = Command & Lease & (
  | { outcome: 'CHECKPOINT'; checkpointVersionId: string; wait: Wait }
  | { outcome: 'WAITING'; wait: Wait; result?: unknown; checkpointVersionId?: string }
  | { outcome: 'SUCCEEDED'; result?: unknown; outputVersionIds?: readonly string[] }
  | { outcome: 'FAILED' | 'CANCELLED' }
);

export type OperationRequest = Command & Lease & Readonly<{
  connectorId: string;
  actionKind: string;
  params: unknown;
  expectedResourceVersion?: string;
}>;

export type Dispatch =
  | { permitted: true; operationId: string; dispatchGeneration: string; params: unknown }
  | { permitted: false; operationId: string; status: string };

export type Receipt = Command & Readonly<{
  operationId: string;
  connectorId: string;
  receiptKey: string;
  evidenceRef: string;
  dispatchGeneration?: string;
  externalRef?: string;
  externalSequence?: string;
  outcome?: TerminalOutcome | 'WAITING_EXTERNAL' | 'UNKNOWN';
  effect?: KnownEffect | 'UNKNOWN';
  reconciliation?: Lease;
  notSent?: Readonly<{ dispatchAttempt?: Lease }>;
}>;

export type ExecutionResult<T> =
  | { kind: 'confirmed'; value: T }
  | { kind: 'rejected'; code: string }
  | { kind: 'unavailable'; retryAfterMs?: number }
  | { kind: 'unknown' };

export type ExecutionPage = Readonly<{
  run: RunRef;
  mode: 'ACTIVE' | 'PAUSED' | 'CANCEL_REQUESTED' | 'SUPERSEDED';
  items: readonly { stepId: string; state: StepState; wait?: Wait;
    checkpointVersionId?: string; operation?: OperationRef }[];
  asOfSeq: string;
  nextCursor?: string;
}>;

interface Calls<Spec> {
  submit: { request: Command & { plan: ExecutionPlan }; value: { run: RunRef } };
  claim: { request: Command; value: Claim<Spec> | null };
  renew: { request: Command & Lease; value: { expiresAt: string } };
  report: { request: Report; value: { status: string } };
  prepareOperation: { request: OperationRequest; value: OperationRef & { paramsDigest: string; approvalId?: string } };
  authorizeDispatch: { request: Command & Lease & { operationId: string }; value: Dispatch };
  receipt: { request: Receipt; value: { status: OperationState } };
  getRun: { request: { run: RunRef; cursor?: string }; value: ExecutionPage };
}

export type ExecutionPort<Spec> = <Method extends keyof Calls<Spec>>(
  method: Method, request: Calls<Spec>[Method]['request'], signal?: AbortSignal,
) => Promise<ExecutionResult<Calls<Spec>[Method]['value']>>;

export type Execution<Spec> = {
  [Method in keyof Calls<Spec>]: (
    request: Calls<Spec>[Method]['request'], signal?: AbortSignal,
  ) => Promise<ExecutionResult<Calls<Spec>[Method]['value']>>;
};

export type ExecutionRunQuery = (runId: string, cursor?: string, signal?: AbortSignal) => Promise<ExecutionPage>;
export type WorkerExecution<Spec> = (planner?: Claim<Spec>, query?: ExecutionRunQuery) => Execution<Spec>;

export function createExecution<Spec>(port: ExecutionPort<Spec>): Execution<Spec> {
  const bind = <Method extends keyof Calls<Spec>>(method: Method) =>
    async (request: Calls<Spec>[Method]['request'], signal?: AbortSignal): Promise<ExecutionResult<Calls<Spec>[Method]['value']>> => {
      if (signal?.aborted) return { kind: 'unavailable' };
      const interrupted = { kind: method === 'getRun' ? 'unavailable' : 'unknown' } as const;
      let onAbort: (() => void) | undefined;
      try {
        if (!signal) return await port(method, request);
        const cancelled = new Promise<typeof interrupted>(resolve => {
          onAbort = () => resolve(interrupted);
          signal.addEventListener('abort', onAbort, { once: true });
        });
        return await Promise.race([cancelled, port(method, request, signal)]);
      } catch {
        return interrupted;
      } finally {
        if (onAbort) signal?.removeEventListener('abort', onAbort);
      }
    };

  return {
    submit: bind('submit'), claim: bind('claim'), renew: bind('renew'), report: bind('report'),
    prepareOperation: bind('prepareOperation'), authorizeDispatch: bind('authorizeDispatch'),
    receipt: bind('receipt'), getRun: bind('getRun'),
  };
}

export { decideReceipt, decideWorkerLoss, validatePlan } from './rules.js';
export type {
  PlanValidation, ReceiptDecision, ReceiptFacts, ReceiptOperation, WorkerLossDecision, WorkerLossFacts,
} from './rules.js';
