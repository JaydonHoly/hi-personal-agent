import { randomUUID } from 'node:crypto';
import { decideReceipt, decideWorkerLoss } from '@personal-agent/execution-sdk';
import type { KnownEffect, OperationState, TerminalOutcome } from '@personal-agent/execution-sdk';
import { replyResourceScope } from '@personal-agent/protocol';
import type {
  DeliveryClaim, DeliveryPermit, DeliveryReport, DispatchResult, ExternalReceipt, OperationDispatch,
  PrepareOperation, ReconcileRef, ReplyResult, ReplyRoute, WorkReceipt, WorkSpec,
} from '@personal-agent/protocol';
import type { WorkerIdentity } from '../../runtime/model.js';
import { digest, guard, json, must, parse, type Store } from '../../storage/store.js';
import type { Access } from '../access/index.js';
import type { WorkQueue, WorkRow } from './queue.js';

type Operation = {
  id: string; work_id: string; notification_id: string | null; connector_id: string; action_kind: string;
  resource_key: string | null; params: string; params_digest: string; status: OperationState; dispatch_generation: number;
  dispatch_attempt_id: string | null;
  external_ref: string | null; external_sequence: string | null; outcome: TerminalOutcome | 'CANCELLED' | null; effect: KnownEffect | null;
  recovery_uncertain: number;
  evidence_conflict: 'REFERENCE' | 'OUTCOME' | 'UNORDERED_OUTCOME' | null;
};
type Receipt = Omit<ExternalReceipt, 'commandId' | 'reconciliation'> & { operationId?: string };
type ReceiptOptions = { retryableNotSent?: boolean; verifiedReconciliation?: boolean; bashAuthorized?: boolean };
type TurnToolResult =
  | { kind: 'ok'; value: unknown }
  | { kind: 'rejected'; code: string }
  | { kind: 'pending'; workRef: string; reason: string }
  | { kind: 'unknown'; operationRef: string };

export class Operations {
  constructor(private readonly db: Store, private readonly queue: WorkQueue, private readonly access: Access,
    private readonly turnChanged: (turnId: string) => void, private readonly bashConnectorId?: string) {}

  private get(id: string): Operation {
    return must(this.db.get(`SELECT *, CAST(external_sequence AS TEXT) AS external_sequence FROM operations
      WHERE workspace_id=:ws AND id=?`, id));
  }

  private forWork(id: string): Operation | undefined {
    return this.db.get('SELECT * FROM operations WHERE workspace_id=:ws AND work_id=?', id);
  }

  isBashConnector(id: string): boolean {
    return id === this.bashConnectorId || Boolean(this.db.get(`
      SELECT 1 FROM work_items WHERE workspace_id=:ws AND kind='TURN_TOOL' AND connector_id=? LIMIT 1`, id));
  }

  private activeRun(id: string) {
    return this.db.get<{ remaining: number; status: string }>(`SELECT r.dispatch_limit-r.dispatched AS remaining, r.status
      FROM runs r JOIN tasks t ON r.workspace_id=t.workspace_id AND r.task_id=t.id
      AND r.id=t.current_run_id AND r.revision_no=t.current_revision_no
      WHERE r.workspace_id=:ws AND r.id=? AND r.mode='ACTIVE'`, id);
  }

  registerTurnTool(turn: WorkRow, capability: string, spec: Extract<WorkSpec, { kind: 'TURN_TOOL' }>): TurnToolResult {
    if (turn.run_id) {
      const run = this.activeRun(turn.run_id);
      if (!run || ['COMPLETED', 'FAILED', 'CANCELLED'].includes(run.status)) {
        return { kind: 'rejected', code: 'TASK_RUN_CLOSED' };
      }
    }
    const conflict = this.resourceConflict(spec.connectorId, spec.resourceKey);
    if (conflict?.status === 'PREPARED') return { kind: 'pending', workRef: conflict.work_id, reason: 'RESOURCE_BUSY' };
    if (conflict) return this.toolResult(this.queue.get(conflict.work_id), conflict);
    const id = randomUUID();
    this.queue.enqueue(id, capability, spec, { connectorId: spec.connectorId, scopeId: turn.scope_id!,
      ...(turn.run_id ? { runId: turn.run_id } : {}), deadlineAt: turn.deadline_at, required: false });
    const operation = this.freeze(id, null, spec.connectorId, spec.action, spec.resourceKey, spec.params);
    this.recordState(operation, 'PREPARED');
    return { kind: 'pending', workRef: id, reason: 'QUEUED' };
  }

  turnToolStatus(turn: WorkRow, id: string): TurnToolResult {
    const work = this.queue.get(id);
    const spec = parse<WorkSpec>(work.spec);
    guard(spec.kind === 'TURN_TOOL' && spec.turnId === turn.id, 'FORBIDDEN', 'Tool work belongs to another turn');
    return this.toolResult(work, must(this.forWork(id)));
  }

  private toolResult(work: WorkRow, operation: Operation): TurnToolResult {
    if (operation.status === 'RESOLVED') {
      if (!operation.dispatch_generation) return { kind: 'rejected', code: work.wait_reason ?? operation.outcome ?? 'NOT_DISPATCHED' };
      return { kind: 'ok', value: { operationId: operation.id, outcome: operation.outcome,
        effect: operation.effect, externalRef: operation.external_ref } };
    }
    if (operation.status === 'RECONCILE') return { kind: 'unknown', operationRef: operation.id };
    return { kind: 'pending', workRef: operation.work_id, reason: work.wait_reason ?? operation.status };
  }

  private resourceConflict(connectorId: string, resource: string, except: string | null = null): Operation | undefined {
    return this.db.get(`SELECT o.* FROM operations o WHERE o.workspace_id=:ws AND o.connector_id=? AND o.resource_key=?
      AND o.status IN ('PREPARED', 'DISPATCHED', 'WAIT_EXTERNAL', 'RECONCILE') AND o.id IS NOT ?
      AND (o.status!='PREPARED' OR ? IS NULL AND EXISTS (SELECT 1 FROM work_items w
        WHERE w.workspace_id=o.workspace_id AND w.id=o.work_id AND w.kind='TURN_TOOL'))
      ORDER BY o.status='PREPARED' LIMIT 1`, connectorId, resource, except, except);
  }

  stopTurnTools(turnId: string): void {
    for (const work of this.db.all<WorkRow>(`SELECT w.* FROM operations o JOIN work_items w
      ON w.workspace_id=o.workspace_id AND w.id=o.work_id WHERE w.workspace_id=:ws
        AND w.kind='TURN_TOOL' AND json_extract(w.spec,'$.turnId')=? AND o.status='PREPARED'`, turnId)) {
      this.cancelTurnTool(work);
    }
  }

  cancelTurnTool(work: WorkRow): void {
    this.resolve(must(this.forWork(work.id)), 'CANCELLED', 'NONE', 'TURN_STOPPED');
  }

  registerDelivery(turnId: string, route: ReplyRoute, payload: ReplyResult): void {
    const id = randomUUID();
    const targetKey = digest(route);
    const resource = replyResourceScope(route);
    this.db.run(`INSERT INTO notifications VALUES(:ws, ?, ?, NULL, ?, ?, ?, 'reply', 'PENDING', ?)`,
      id, turnId, route.connectorId, json(route), targetKey, Date.now());
    this.queue.enqueue(id, `gateway.delivery.${route.connectorId}`, { kind: 'DELIVERY', connectorId: route.connectorId, notificationId: id },
      { connectorId: route.connectorId, deadlineAt: Date.now() + 7 * 86_400_000 });
    this.freeze(id, id, route.connectorId, 'channel.send', resource, { target: route, payload });
    this.notification(id, 'PENDING', 'PREPARED');
  }

  private freeze(workId: string, notificationId: string | null, connectorId: string, actionKind: string,
    resource: string | null, params: unknown, old?: Operation) {
    const paramsDigest = digest({ connectorId, actionKind, resource, params });
    if (old) {
      guard(old.params_digest === paramsDigest, 'OPERATION_CONFLICT', 'Operation parameters are already frozen');
      return old;
    }
    const id = randomUUID();
    return must(this.db.get<Operation>(`INSERT INTO operations(workspace_id, id, work_id, notification_id, connector_id, action_kind,
      resource_key, params, params_digest, status) VALUES(:ws, ?, ?, ?, ?, ?, ?, ?, ?, 'PREPARED') RETURNING *`,
    id, workId, notificationId, connectorId, actionKind, resource, json(params), paramsDigest));
  }

  prepare(worker: WorkerIdentity, { operationSnapshot, ...request }: PrepareOperation, connectorAllowed: (work: WorkRow) => boolean) {
    const prepared = this.db.command(worker.id, request.commandId, ['work.prepareOperation', request], () => {
      const { work, attempt } = this.queue.effective(worker, request);
      guard(connectorAllowed(work), 'FORBIDDEN', 'Connector is outside the attempt capability');
      guard(attempt.purpose !== 'RECONCILE' && (work.kind === 'STEP' || work.kind === 'TURN_TOOL'),
        'FORBIDDEN', 'This attempt cannot prepare an external operation');
      const step = parse<{ connectorId?: string; action: string; resourceKey?: string; params?: unknown }>(work.spec);
      guard(step.connectorId === request.connectorId && step.action === request.actionKind &&
        digest(step.params) === digest(request.params), 'OPERATION_CONFLICT', 'Action differs from the frozen step specification');
      guard(work.kind === 'TURN_TOOL' || !this.isBashConnector(request.connectorId),
        'FORBIDDEN', 'Only turn tools can write through a Bash connector');
      const op = this.freeze(work.id, null, request.connectorId, request.actionKind, step.resourceKey ?? null, request.params,
        this.forWork(work.id));
      const foundGrant = this.access.grant(op.connector_id, op.resource_key, op.action_kind);
      const approvalId = foundGrant ? undefined : this.access.approval(op.id, op.params_digest, work.deadline_at).id;
      return { operationId: op.id, paramsDigest: op.params_digest, status: op.status, approvalId };
    });
    if (!operationSnapshot) return prepared;
    const op = this.get(prepared.operationId);
    return { ...prepared, status: op.status, dispatchGeneration: String(op.dispatch_generation), externalRef: op.external_ref ?? undefined };
  }

  dispatch(worker: WorkerIdentity, request: DeliveryClaim & { connectorId?: string }, gateway: boolean,
    connectorReady?: (work: WorkRow) => boolean): OperationDispatch {
    const { connectorId, ...claim } = request;
    const requestDigest = digest([gateway ? 'gateway.authorizeDispatch' : 'work.authorizeDispatch', claim]);
    const old = this.db.previous<{ operationId: string }>(worker.id, request.commandId, requestDigest);
    const operation = this.get(request.operationId);
    guard(Boolean(operation.notification_id) === gateway, 'FORBIDDEN', 'Wrong dispatch entry for this operation');
    guard(connectorId === undefined || connectorId === operation.connector_id, 'FORBIDDEN', 'Dispatch belongs to another connector');
    const snapshot = {
      permitted: false, operationId: operation.id, status: operation.status, dispatchGeneration: String(operation.dispatch_generation),
    };
    if (old) return snapshot;
    const { work, attempt } = this.queue.effective(worker, request);
    guard(work.id === operation.work_id, 'FORBIDDEN', 'Attempt does not own the operation');
    this.db.record(worker.id, request.commandId, requestDigest, { operationId: operation.id });
    if (operation.status === 'PREPARED' && attempt.purpose !== 'RECONCILE' && connectorReady && !connectorReady(work)) {
      this.queue.holdUnsent(work, 'RETRY');
      return { ...snapshot, status: 'CONNECTOR_UNAVAILABLE' };
    }
    if (operation.status !== 'PREPARED' || attempt.purpose === 'RECONCILE') return snapshot;
    guard(work.kind === 'TURN_TOOL' || !this.isBashConnector(operation.connector_id),
      'FORBIDDEN', 'Only turn tools can write through a Bash connector');
    if (this.db.header().paused) return { ...snapshot, status: 'DISPATCH_PAUSED' };
    if (work.run_id) {
      const current = this.activeRun(work.run_id);
      guard(current, 'STATE_CONFLICT', 'Execution is no longer active');
      if (work.kind !== 'TURN_TOOL' && current.remaining <= 0) {
        this.resolve(operation, 'FAILED', 'NONE');
        return { ...snapshot, status: 'RUN_BUDGET_EXHAUSTED' };
      }
    }
    if (!this.queue.dependenciesValid(work.id)) {
      this.queue.holdUnsent(work, 'RETRY', Date.now() + 500);
      return { ...snapshot, status: 'DEPENDENCY_UNCONFIRMED' };
    }
    if (operation.resource_key && this.resourceConflict(operation.connector_id, operation.resource_key, operation.id)) {
      if (work.kind === 'TURN_TOOL') this.resolve(operation, 'FAILED', 'NONE', 'RESOURCE_BUSY');
      else this.queue.holdUnsent(work, 'RETRY', Date.now() + 1_000);
      return { ...snapshot, status: 'RESOURCE_BUSY' };
    }
    const grantId = this.access.grant(operation.connector_id, operation.resource_key, operation.action_kind);
    if (!grantId) {
      const approval = this.access.approval(operation.id, operation.params_digest, work.deadline_at);
      if (approval.decision === 'REJECTED') {
        this.resolve(operation, 'FAILED', 'NONE');
        return { ...snapshot, status: 'APPROVAL_REJECTED' };
      }
      if (approval.decision !== 'APPROVED' || approval.expires_at <= Date.now() || operation.dispatch_generation > 0) {
        this.queue.holdUnsent(work, 'APPROVAL');
        return { ...snapshot, status: 'APPROVAL_REQUIRED' };
      }
    }
    const generation = operation.dispatch_generation + 1;
    this.db.run(`UPDATE operations SET status='DISPATCHED', dispatch_generation=?, dispatch_attempt_id=?, grant_id=?,
      external_ref=NULL, external_sequence=NULL, outcome=NULL, effect=NULL WHERE workspace_id=:ws AND id=?`,
    generation, attempt.id, grantId ?? null, operation.id);
    this.db.run('INSERT INTO operation_dispatches VALUES(:ws, ?, ?, ?, ?)', operation.id, generation, grantId ?? null, Date.now());
    if (work.run_id && work.kind !== 'TURN_TOOL') {
      this.db.run('UPDATE runs SET dispatched=dispatched+1 WHERE workspace_id=:ws AND id=?', work.run_id);
    }
    this.recordState(operation, 'DISPATCHED');
    return { permitted: true, operationId: operation.id, dispatchGeneration: String(generation), status: 'DISPATCHED', params: parse(operation.params) };
  }

  gatewayDispatch(worker: WorkerIdentity, request: DeliveryClaim & { connectorId?: string }): DispatchResult {
    const result = this.dispatch(worker, request, true);
    return result.permitted
      ? { kind: 'permitted', permit: { ...(result.params as Pick<DeliveryPermit, 'target' | 'payload'>),
        operationId: result.operationId, dispatchGeneration: result.dispatchGeneration } }
      : { kind: 'not-permitted', reason: result.status };
  }

  permissionStillValid(operationId: string): boolean {
    const row = this.db.get<{ expires_at: number | null }>(`SELECT CASE WHEN o.grant_id IS NOT NULL THEN g.expires_at
      ELSE a.expires_at END AS expires_at FROM operations o
      LEFT JOIN grants g ON g.workspace_id=o.workspace_id AND g.id=o.grant_id AND g.revoked_at IS NULL
      LEFT JOIN approvals a ON a.workspace_id=o.workspace_id AND a.operation_id=o.id AND a.decision='APPROVED'
      WHERE o.workspace_id=:ws AND o.id=?`, operationId);
    return Boolean(row?.expires_at && row.expires_at > Date.now());
  }

  loss(work: WorkRow, canResume: boolean, now: number) {
    const op = this.forWork(work.id);
    const decision = decideWorkerLoss({ operationStatus: op?.status, canResume, now,
      deadlineAt: work.deadline_at, attemptsRemaining: work.retry_limit - work.tries });
    if (op) {
      if (decision === 'RECONCILE') this.reconcile(op);
      if (decision === 'RESOLVE_UNSENT') this.resolve(op, 'FAILED', 'NONE');
    }
    return decision;
  }

  private reconcile(operation: Operation, conflict?: Operation['evidence_conflict'], evidenceRef?: string): WorkRow {
    this.db.run(`UPDATE operations SET status='RECONCILE', evidence_conflict=COALESCE(?, evidence_conflict)
      WHERE workspace_id=:ws AND id=?`, conflict ?? null, operation.id);
    const work = this.queue.get(operation.work_id);
    this.queue.state(work, 'RECONCILE', { reason: 'RECONCILE', wakeAt: Date.now() + 500 });
    this.recordState(operation, 'RECONCILE', evidenceRef);
    return work;
  }

  private resolve(operation: Operation, outcome: string, effect: string, reason?: string, evidenceRef?: string): void {
    this.db.run(`UPDATE operations SET status='RESOLVED', outcome=?, effect=?, recovery_uncertain=0, evidence_conflict=NULL
      WHERE workspace_id=:ws AND id=?`,
      outcome, effect, operation.id);
    this.queue.state(this.queue.get(operation.work_id), outcome === 'SUCCEEDED' ? 'SUCCEEDED' :
      outcome === 'CANCELLED' ? 'CANCELLED' : 'FAILED', { reason });
    this.recordState(operation, 'RESOLVED', evidenceRef);
  }

  notification(id: string, status: string, operationStatus?: string): void {
    this.db.run('UPDATE notifications SET status=? WHERE workspace_id=:ws AND id=?', status, id);
    const row = must(this.db.get<{ scope_id: string }>(`SELECT COALESCE(t.scope_id, e.scope_id) AS scope_id FROM notifications n
      LEFT JOIN turns t ON t.workspace_id=n.workspace_id AND t.id=n.turn_id
      LEFT JOIN events e ON e.workspace_id=n.workspace_id AND e.id=n.event_id WHERE n.workspace_id=:ws AND n.id=?`, id));
    this.db.change('notification.changed', id, { status, operationStatus }, row.scope_id);
  }

  private recordState(operation: Operation, status: string, evidenceRef?: string): void {
    const work = this.queue.get(operation.work_id);
    if (work.kind === 'TURN_TOOL') {
      const { turnId } = parse<Extract<WorkSpec, { kind: 'TURN_TOOL' }>>(work.spec);
      this.turnChanged(turnId);
    }
    if (operation.notification_id) {
      const notificationStatus = work.state === 'SUCCEEDED' ? 'SENT' : work.state === 'FAILED' ? 'FAILED' :
        work.state === 'RUNNING' ? 'SENDING' : 'PENDING';
      this.notification(operation.notification_id, notificationStatus, status);
    } else if (work.run_id) {
      const seq = this.db.change('run.changed', work.run_id, { operationId: operation.id, operationStatus: status }, work.scope_id ?? undefined);
      const current = this.get(operation.id);
      this.db.run('INSERT INTO execution_entries VALUES(:ws, ?, ?, ?, ?, ?, ?, ?, ?)',
        work.run_id, seq, work.id, operation.id, 'operation.changed', operation.connector_id, json({
          status, outcome: current.outcome ?? undefined, effect: current.effect ?? undefined,
          externalRef: current.external_ref ?? undefined, evidenceRef,
        }), Date.now());
    }
  }

  verifyReconciliation(worker: WorkerIdentity, operationId: string, commandId: string, lease?: ReconcileRef, connectorId?: string): boolean {
    if (!lease) return false;
    const { work, attempt } = this.queue.effective(worker, { ...lease, commandId });
    const operation = this.get(operationId);
    guard(attempt.purpose === 'RECONCILE' && operation.work_id === work.id &&
      (connectorId === undefined || operation.connector_id === connectorId),
      'FORBIDDEN', 'Attempt cannot verify this operation');
    return true;
  }

  workReceipt(worker: WorkerIdentity, { commandId, reconciliation, notSent, ...receipt }: WorkReceipt,
    authorization: { connector: boolean; bash: boolean }) {
    const verifiedReconciliation = this.verifyReconciliation(worker, receipt.operationId, commandId, reconciliation, receipt.connectorId);
    guard(authorization.connector || worker.kind === 'instance' && (this.ownsDispatch(worker, receipt) || verifiedReconciliation),
      'FORBIDDEN', 'Receipt requires the original dispatch or an effective reconciliation');
    if (notSent) {
      guard(receipt.outcome === 'FAILED' && receipt.effect === 'NONE' && receipt.dispatchGeneration !== undefined,
        'BAD_REQUEST', 'Confirmed non-dispatch requires a failed result with no effect and a dispatch generation');
      const op = this.get(receipt.operationId);
      guard(op.connector_id === receipt.connectorId && this.queue.get(op.work_id).kind === 'STEP',
        'FORBIDDEN', 'Confirmed non-dispatch requires a matching step operation');
      if (!verifiedReconciliation) {
        guard(notSent.dispatchAttempt, 'FORBIDDEN', 'Confirmed non-dispatch requires an effective attempt');
        const { attempt } = this.queue.effective(worker, { ...notSent.dispatchAttempt, commandId });
        guard(attempt.id === op.dispatch_attempt_id, 'FORBIDDEN', 'Attempt does not own this dispatch');
      }
    }
    return this.receipt(receipt, { verifiedReconciliation, retryableNotSent: Boolean(notSent), bashAuthorized: authorization.bash });
  }

  recoverPartial(limit: number, recoverTurnRun: (runId: string) => void): number {
    const operations = this.db.all<{ id: string }>(`SELECT id FROM operations
      WHERE workspace_id=:ws AND status='RESOLVED' AND effect='PARTIAL' ORDER BY id LIMIT ?`, limit);
    for (const { id } of operations) {
      const work = this.reconcile(this.get(id));
      if (work.kind === 'TURN_TOOL' && work.run_id) recoverTurnRun(work.run_id);
    }
    return operations.length;
  }

  private ownsDispatch(worker: WorkerIdentity, receipt: Receipt & { operationId: string }): boolean {
    return Boolean(receipt.dispatchGeneration && this.db.get(`SELECT 1 FROM operations o
      JOIN attempts a ON a.workspace_id=o.workspace_id AND a.id=o.dispatch_attempt_id
      WHERE o.workspace_id=:ws AND o.id=? AND o.connector_id=? AND o.dispatch_generation=?
        AND a.worker_id=? AND a.instance_generation=?`,
    receipt.operationId, receipt.connectorId, receipt.dispatchGeneration, worker.id, worker.generation));
  }

  recoverUnattached(limit: number): void {
    const pending = this.db.all<{ payload: string }>(`SELECT r.payload FROM operation_receipts r WHERE r.workspace_id=:ws
      AND r.operation_id IS NULL AND (SELECT count(*) FROM operations o WHERE o.workspace_id=r.workspace_id
        AND o.connector_id=r.connector_id AND o.external_ref=json_extract(r.payload,'$.externalRef'))=1
      AND json_extract(r.payload,'$.operationId') IS NULL AND NOT EXISTS (
        SELECT 1 FROM operations o JOIN work_items w ON w.workspace_id=o.workspace_id AND w.id=o.work_id
        WHERE o.workspace_id=r.workspace_id AND o.connector_id=r.connector_id AND w.kind='TURN_TOOL'
          AND o.external_ref=json_extract(r.payload,'$.externalRef')
      ) ORDER BY r.received_at, r.receipt_key LIMIT ?`, limit);
    for (const { payload } of pending) this.receipt(parse(payload));
  }

  receipt(request: Receipt, { retryableNotSent = false, verifiedReconciliation = false, bashAuthorized = false }: ReceiptOptions = {}): { status: string } {
    const requestDigest = digest([request, retryableNotSent]);
    const old = this.db.get<{ digest: string; operation_id: string | null }>(`SELECT digest, operation_id FROM operation_receipts
      WHERE workspace_id=:ws AND connector_id=? AND receipt_key=?`, request.connectorId, request.receiptKey);
    guard(!old || old.digest === requestDigest, 'IDEMPOTENCY_CONFLICT', 'Receipt key has different evidence');
    let operation: Operation | undefined;
    if (old?.operation_id) {
      operation = this.get(old.operation_id);
    } else if (request.operationId) {
      operation = this.db.get(`SELECT *, CAST(external_sequence AS TEXT) AS external_sequence FROM operations
        WHERE workspace_id=:ws AND id=? AND connector_id=?`, request.operationId, request.connectorId);
    } else if (request.externalRef) {
      const matches = this.db.all<{ id: string }>('SELECT id FROM operations WHERE workspace_id=:ws AND connector_id=? AND external_ref=? LIMIT 2',
        request.connectorId, request.externalRef);
      if (matches.length === 1) operation = this.get(matches[0].id);
    }
    const work = operation && this.queue.get(operation.work_id);
    const bashOperation = work?.kind === 'TURN_TOOL';
    if (bashOperation) {
      guard(bashAuthorized, 'FORBIDDEN', 'Bash receipt requires the paired capability and connector');
      guard(request.dispatchGeneration !== undefined, 'BAD_REQUEST', 'Bash receipt requires its original dispatch generation');
    }
    if (!old) this.db.run('INSERT INTO operation_receipts VALUES(:ws, ?, ?, ?, ?, ?, ?, ?)', request.connectorId, request.receiptKey,
      operation?.id ?? null, request.dispatchGeneration ?? null, json(request), requestDigest, Date.now());
    else if (!old.operation_id && operation) this.db.run(
      'UPDATE operation_receipts SET operation_id=? WHERE workspace_id=:ws AND connector_id=? AND receipt_key=?',
      operation.id, request.connectorId, request.receiptKey);
    if (!operation || !work) return { status: 'RECONCILE' };
    const decision = decideReceipt({
      operation: {
        operationId: operation.id, status: operation.status, dispatchGeneration: String(operation.dispatch_generation),
        externalRef: operation.external_ref ?? undefined, externalSequence: operation.external_sequence ?? undefined,
        outcome: operation.outcome ?? undefined, effect: operation.effect ?? undefined,
        evidenceConflict: operation.evidence_conflict ?? undefined, recoveryUncertain: Boolean(operation.recovery_uncertain),
      },
      receipt: request, previousReceipt: old ? old.operation_id ? 'ATTACHED' : 'UNATTACHED' : undefined,
      verifiedReconciliation, requireMatchingGenerationOnRestore: bashOperation,
      retryableNotSent, attemptsRemaining: work.retry_limit - work.tries,
      retryAuthorized: retryableNotSent && Boolean(this.access.grant(operation.connector_id, operation.resource_key, operation.action_kind)),
    });
    if ((decision.kind === 'keep' || decision.kind === 'advance-sequence') && !old?.operation_id && work.kind === 'TURN_TOOL') {
      const { turnId } = parse<Extract<WorkSpec, { kind: 'TURN_TOOL' }>>(work.spec);
      this.turnChanged(turnId);
    }
    if (decision.kind === 'keep') return { status: operation.status };
    if (decision.kind === 'advance-sequence') {
      this.db.run('UPDATE operations SET external_sequence=? WHERE workspace_id=:ws AND id=?', decision.externalSequence, operation.id);
      return { status: operation.status };
    }
    if (decision.kind === 'reference-conflict') {
      this.reconcile(operation, 'REFERENCE', request.evidenceRef);
      return { status: 'RECONCILE' };
    }
    if (decision.kind === 'outcome-conflict') {
      this.db.run("UPDATE operations SET external_sequence=?, effect=CASE WHEN ?='PARTIAL' THEN 'PARTIAL' ELSE effect END WHERE workspace_id=:ws AND id=?",
        decision.externalSequence, request.effect ?? null, operation.id);
      this.reconcile(operation, decision.ordered ? 'OUTCOME' : 'UNORDERED_OUTCOME', request.evidenceRef);
      return { status: 'RECONCILE' };
    }
    if (request.externalRef || request.externalSequence) this.db.run(`UPDATE operations SET external_ref=COALESCE(?, external_ref),
      external_sequence=COALESCE(?, external_sequence) WHERE workspace_id=:ws AND id=?`,
    request.externalRef ?? null, request.externalSequence ?? null, operation.id);
    if (decision.kind === 'retry') {
      this.db.run(`UPDATE operations SET status='PREPARED', outcome='FAILED', effect='NONE', evidence_conflict=NULL
        WHERE workspace_id=:ws AND id=?`, operation.id);
      this.queue.state(work, 'WAITING', { reason: 'RETRY', wakeAt: Date.now() + 500 * work.tries });
      this.recordState(operation, 'PREPARED', request.evidenceRef);
    } else if (decision.kind === 'resolve') {
      this.resolve(operation, decision.outcome, decision.effect, undefined, request.evidenceRef);
    } else if (decision.kind === 'wait-external') {
      this.db.run("UPDATE operations SET status='WAIT_EXTERNAL' WHERE workspace_id=:ws AND id=?", operation.id);
      this.queue.state(work, 'RECONCILE', { reason: 'EXTERNAL', wakeAt: Date.now() + 10_000 });
      this.recordState(operation, 'WAIT_EXTERNAL', request.evidenceRef);
    } else {
      if (decision.kind === 'partial') this.db.run(
        "UPDATE operations SET effect='PARTIAL' WHERE workspace_id=:ws AND id=?", operation.id);
      this.reconcile(operation, undefined, request.evidenceRef);
    }
    return { status: this.get(operation.id).status };
  }

  deliveryReceipt(worker: WorkerIdentity, report: DeliveryReport, authorizedConnectors: readonly string[]) {
    const operation = this.get(report.operationId);
    guard(operation.notification_id && authorizedConnectors.includes(operation.connector_id), 'FORBIDDEN', 'Cannot report for this delivery');
    const base = { operationId: report.operationId, connectorId: operation.connector_id,
      receiptKey: report.receiptKey, dispatchGeneration: report.dispatchGeneration };
    const { evidence } = report;
    const verifiedReconciliation = this.verifyReconciliation(worker, operation.id, report.commandId, report.reconciliation);
    if (evidence.kind === 'accepted') return this.receipt({
      ...base, externalRef: evidence.platformMessageId, evidenceRef: evidence.evidenceRef, outcome: 'SUCCEEDED', effect: 'APPLIED',
    }, { verifiedReconciliation });
    if (evidence.kind === 'not-sent') return this.receipt({
      ...base, evidenceRef: evidence.code, outcome: 'FAILED', effect: 'NONE',
    }, { retryableNotSent: evidence.retryable, verifiedReconciliation });
    return this.receipt({ ...base, evidenceRef: evidence.reason, outcome: 'UNKNOWN', effect: 'UNKNOWN' }, { verifiedReconciliation });
  }

  status() {
    return {
      dispatchPaused: Boolean(this.db.header().paused),
      operations: this.db.all(`SELECT o.id AS operationId, o.connector_id AS connectorId, o.status, o.outcome, o.effect,
        CAST(o.dispatch_generation AS TEXT) AS dispatchGeneration, o.external_ref AS externalRef, a.id AS approvalId,
        CASE WHEN a.id IS NOT NULL THEN o.params_digest END AS paramsDigest
        FROM operations o LEFT JOIN approvals a ON a.workspace_id=o.workspace_id AND a.operation_id=o.id
        WHERE o.workspace_id=:ws AND o.status!='RESOLVED' ORDER BY o.rowid DESC LIMIT 100`),
      unattachedReceipts: must(this.db.get<{ count: number }>(`SELECT count(*) AS count FROM operation_receipts
        WHERE workspace_id=:ws AND operation_id IS NULL`)).count,
    };
  }

  forTurn(id: string) {
    const operations = this.db.all<Record<string, unknown> & { receiptEvidence: string }>(`SELECT o.id AS operationId, w.id AS workId,
      json_extract(w.spec,'$.callRef') AS callRef,
      o.status, o.outcome, o.effect, o.external_ref AS externalRef, CAST(o.dispatch_generation AS TEXT) AS dispatchGeneration,
      (SELECT json_group_array(json_object('receiptKey', receipt_key, 'evidenceRef', json_extract(payload, '$.evidenceRef'),
        'outcome', json_extract(payload, '$.outcome'), 'effect', json_extract(payload, '$.effect'),
        'dispatchGeneration', CAST(dispatch_generation AS TEXT)))
        FROM (SELECT receipt_key, payload, dispatch_generation FROM operation_receipts r
          WHERE r.workspace_id=o.workspace_id AND r.connector_id=o.connector_id AND r.operation_id=o.id
          ORDER BY received_at DESC, receipt_key DESC LIMIT 4)) AS receiptEvidence
      FROM work_items w JOIN operations o ON o.workspace_id=w.workspace_id AND o.work_id=w.id
      WHERE w.workspace_id=:ws AND w.kind='TURN_TOOL' AND json_extract(w.spec,'$.turnId')=?
      ORDER BY w.created_at, w.id`, id);
    return operations.map(({ receiptEvidence, ...operation }) => ({
      ...operation, ...(receiptEvidence !== '[]' ? { receiptEvidence: parse(receiptEvidence) } : {}),
    }));
  }
}
