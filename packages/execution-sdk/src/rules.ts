import type { ExecutionPlan, KnownEffect, OperationRef, OperationState, Receipt, TerminalOutcome } from './index.js';

export type PlanValidation =
  | { valid: true }
  | { valid: false; code: 'DUPLICATE_STEP' | 'DUPLICATE_DEPENDENCY' | 'UNKNOWN_DEPENDENCY_OR_OUTPUT' | 'DEPENDENCY_CYCLE' };

export function validatePlan(plan: Pick<ExecutionPlan, 'steps'>, outputKeys: ReadonlySet<string>): PlanValidation {
  const remaining = new Map(plan.steps.map(step => [step.key, new Set(step.dependsOn)]));
  if (remaining.size !== plan.steps.length) return { valid: false, code: 'DUPLICATE_STEP' };
  for (const step of plan.steps) {
    if (remaining.get(step.key)!.size !== step.dependsOn.length) return { valid: false, code: 'DUPLICATE_DEPENDENCY' };
    if (!step.outputKeys.every(key => outputKeys.has(key)) || !step.dependsOn.every(key => remaining.has(key))) {
      return { valid: false, code: 'UNKNOWN_DEPENDENCY_OR_OUTPUT' };
    }
  }
  while (remaining.size) {
    const ready = [...remaining].filter(([, dependencies]) => dependencies.size === 0);
    if (!ready.length) return { valid: false, code: 'DEPENDENCY_CYCLE' };
    for (const [key] of ready) {
      remaining.delete(key);
      for (const dependencies of remaining.values()) dependencies.delete(key);
    }
  }
  return { valid: true };
}

export type WorkerLossFacts = Readonly<{
  operationStatus?: OperationState;
  canResume: boolean;
  now: number;
  deadlineAt: number;
  attemptsRemaining: number;
}>;

export type WorkerLossDecision = 'READY' | 'FAILED' | 'RESOLVE_UNSENT' | 'RECONCILE';

export function decideWorkerLoss(facts: WorkerLossFacts): WorkerLossDecision {
  const status = facts.operationStatus;
  if (status === 'DISPATCHED' || status === 'WAIT_EXTERNAL' || status === 'RECONCILE') return 'RECONCILE';
  const exhausted = facts.deadlineAt <= facts.now || facts.attemptsRemaining <= 0;
  if (status === 'PREPARED' && exhausted) return 'RESOLVE_UNSENT';
  return exhausted || !facts.canResume ? 'FAILED' : 'READY';
}

export type ReceiptOperation = OperationRef & Readonly<{
  externalSequence?: string;
  outcome?: TerminalOutcome | 'CANCELLED';
  effect?: KnownEffect;
  evidenceConflict?: 'REFERENCE' | 'OUTCOME' | 'UNORDERED_OUTCOME';
  recoveryUncertain: boolean;
}>;

export type ReceiptFacts = Readonly<{
  /** The authority has already bound the evidence to this operation and connector. */
  operation: ReceiptOperation;
  receipt: Pick<Receipt, 'dispatchGeneration' | 'externalRef' | 'externalSequence' | 'outcome' | 'effect'>;
  previousReceipt?: 'ATTACHED' | 'UNATTACHED';
  verifiedReconciliation: boolean;
  requireMatchingGenerationOnRestore?: boolean;
  retryableNotSent: boolean;
  attemptsRemaining: number;
  retryAuthorized: boolean;
}>;

export type ReceiptDecision =
  | { kind: 'keep' }
  | { kind: 'reference-conflict' }
  | { kind: 'advance-sequence'; externalSequence: string }
  | { kind: 'outcome-conflict'; externalSequence: string | null; ordered: boolean }
  | { kind: 'reconcile' }
  | { kind: 'partial' }
  | { kind: 'wait-external' }
  | { kind: 'retry' }
  | { kind: 'resolve'; outcome: TerminalOutcome; effect: Exclude<KnownEffect, 'PARTIAL'> };

export function decideReceipt(facts: ReceiptFacts): ReceiptDecision {
  const { operation: op, receipt, previousReceipt, verifiedReconciliation } = facts;
  const keep = { kind: 'keep' } as const;
  if (previousReceipt === 'ATTACHED' && !verifiedReconciliation) return keep;
  if (op.recoveryUncertain) {
    if (!verifiedReconciliation || previousReceipt) return keep;
    if (facts.requireMatchingGenerationOnRestore && op.dispatchGeneration !== '0' &&
      receipt.dispatchGeneration !== op.dispatchGeneration) return keep;
  } else {
    if (op.dispatchGeneration === '0' ||
      receipt.dispatchGeneration !== undefined && receipt.dispatchGeneration !== op.dispatchGeneration) return keep;
    if (receipt.dispatchGeneration === undefined && BigInt(op.dispatchGeneration) > 1n &&
      (!op.externalRef || op.externalRef !== receipt.externalRef)) return keep;
  }
  const { outcome, effect, externalRef, externalSequence } = receipt;
  const terminal = outcome === 'SUCCEEDED' || outcome === 'FAILED' || outcome === 'UNSUPPORTED' ? outcome : undefined;
  if (op.status === 'PREPARED' && effect !== 'APPLIED' && effect !== 'PARTIAL') return keep;
  const order = op.externalSequence && externalSequence ? BigInt(externalSequence) - BigInt(op.externalSequence) : undefined;
  if (order !== undefined && order < 0n) return keep;
  if (op.evidenceConflict === 'REFERENCE' && (!verifiedReconciliation || !externalRef)) return keep;
  if (op.externalRef && externalRef && op.externalRef !== externalRef && !verifiedReconciliation) {
    return { kind: 'reference-conflict' };
  }
  if (op.status === 'RESOLVED') {
    if ((terminal || effect === 'PARTIAL') && effect && effect !== 'UNKNOWN' &&
      (op.outcome !== outcome || op.effect !== effect)) {
      return { kind: 'outcome-conflict', externalSequence: externalSequence ?? op.externalSequence ?? null, ordered: order !== undefined };
    }
    if (terminal && terminal === op.outcome && effect === op.effect && externalSequence && (order === undefined || order > 0n)) {
      return { kind: 'advance-sequence', externalSequence };
    }
    return keep;
  }
  if (op.effect === 'PARTIAL' && !verifiedReconciliation) return keep;
  if (effect === 'PARTIAL') return { kind: 'partial' };
  if (op.evidenceConflict === 'UNORDERED_OUTCOME' && !verifiedReconciliation) return keep;
  if (op.evidenceConflict === 'OUTCOME' && !verifiedReconciliation && (order === undefined || order <= 0n)) return keep;
  if (!op.recoveryUncertain && op.effect !== 'PARTIAL' && facts.retryableNotSent &&
    (op.status === 'DISPATCHED' || verifiedReconciliation) &&
    effect === 'NONE' && facts.attemptsRemaining > 0 && facts.retryAuthorized) return { kind: 'retry' };
  if (terminal && (effect === 'NONE' || effect === 'APPLIED')) {
    return { kind: 'resolve', outcome: terminal, effect };
  }
  if (outcome === 'WAITING_EXTERNAL' && externalRef) return { kind: 'wait-external' };
  return { kind: 'reconcile' };
}
