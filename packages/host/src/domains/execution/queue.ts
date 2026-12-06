import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { decideWorkerLoss, type WorkerLossDecision } from '@personal-agent/execution-sdk';
import type { LeaseRef, ReplyRoute, WorkClaim, WorkSpec } from '@personal-agent/protocol';
import type { AgentConfig, DeviceCapability, WorkerIdentity } from '../../runtime/model.js';
import { guard, hash, iso, json, must, parse, type Store } from '../../storage/store.js';

export type WorkRow = {
  id: string; kind: WorkSpec['kind']; capability: string; contract_major: number; provider_id: string | null;
  provider_version: string | null; provider_digest: string | null; binding_generation: number | null; connector_id: string | null;
  credential_connector_id: string | null; spec: string;
  lane: number; state: string; created_at: number; wake_at: number; deadline_at: number; retry_limit: number;
  tries: number; generation: number; attempt_id: string | null; checkpoint_version_id: string | null; wait_reason: string | null;
  run_id: string | null; scope_id: string | null; required: number; result: string | null;
};

export type Attempt = {
  id: string; work_id: string; worker_id: string; instance_generation: number; generation: number;
  purpose: WorkClaim['purpose']; lease_token_hash: string; expires_at: number; state: string;
};

export type Route = DeviceCapability & { providerId: string; providerVersion: string; providerDigest: string;
  bindingGeneration: string; schemaId: string };

const unmetDependencies = `WITH RECURSIVE ancestors(id) AS (
  SELECT depends_on_step_id FROM step_dependencies WHERE workspace_id=:ws AND step_id=w.id
  UNION SELECT d.depends_on_step_id FROM step_dependencies d JOIN ancestors a ON a.id=d.step_id WHERE d.workspace_id=:ws
) SELECT 1 FROM ancestors a JOIN work_items p ON p.workspace_id=:ws AND p.id=a.id WHERE p.state!='SUCCEEDED'`;

type EnqueueOptions = {
  lane?: 0 | 1; connectorId?: string; scopeId?: string; runId?: string; deadlineAt?: number; retryLimit?: number;
  state?: 'READY' | 'BLOCKED'; required?: boolean; major?: number;
};

export class WorkQueue {
  private readonly secret = randomBytes(32);
  onState: (work: WorkRow, state: string) => void = () => {};
  onLoss = (work: WorkRow, canResume: boolean, now: number): WorkerLossDecision =>
    decideWorkerLoss({ canResume, now, deadlineAt: work.deadline_at, attemptsRemaining: work.retry_limit - work.tries });

  constructor(private readonly db: Store, private readonly leaseMs: number, private readonly modelConnectorId?: string,
    private readonly bash?: AgentConfig['bash']) {}

  enqueue(id: string, capability: string, spec: WorkSpec, options: EnqueueOptions = {}): void {
    const now = Date.now();
    const credential = options.connectorId ?? (['RESOLVE_INPUT', 'REPLY', 'PLAN'].includes(spec.kind) ? this.modelConnectorId : undefined);
    this.db.run(`INSERT INTO work_items(workspace_id, id, kind, capability, contract_major, connector_id, credential_connector_id, spec, lane,
      state, created_at, wake_at, deadline_at, retry_limit, run_id, scope_id, required)
      VALUES(:ws, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, spec.kind, capability, options.major ?? 1, options.connectorId ?? null, credential ?? null, json(spec), options.lane ?? 1,
    options.state ?? 'READY', now, now, options.deadlineAt ?? now + 86_400_000, options.retryLimit ?? 3,
    options.runId ?? null, options.scopeId ?? null, options.required === false ? 0 : 1);
    this.db.run(`UPDATE work_items AS w SET (provider_id, provider_version, provider_digest, binding_generation)=(
      SELECT extension_id, provider_version, provider_digest, generation FROM capability_bindings b WHERE b.workspace_id=:ws
      AND b.capability=w.capability AND b.major=w.contract_major AND b.active=1
    ) WHERE w.workspace_id=:ws AND w.id=?`, id);
  }

  get(id: string): WorkRow {
    return must(this.db.get<WorkRow>('SELECT * FROM work_items WHERE workspace_id=:ws AND id=?', id));
  }

  rebindUnsentDelivery(route: Route): void {
    if (!route.capability.startsWith('gateway.delivery.')) return;
    this.db.run(`UPDATE work_items AS w SET provider_version=?, provider_digest=?, binding_generation=?
      WHERE w.workspace_id=:ws AND w.capability=? AND w.contract_major=? AND w.provider_id=? AND w.provider_digest!=?
      AND w.state IN ('READY','WAITING','BLOCKED') AND EXISTS (SELECT 1 FROM capability_bindings b
        WHERE b.workspace_id=w.workspace_id AND b.capability=w.capability AND b.major=w.contract_major
          AND b.generation=w.binding_generation AND b.schema_id=?)
      AND EXISTS (SELECT 1 FROM operations o WHERE o.workspace_id=w.workspace_id AND o.work_id=w.id
        AND o.status='PREPARED' AND o.recovery_uncertain=0 AND (o.dispatch_generation=0 OR o.effect='NONE'))`,
    route.providerVersion, route.providerDigest, route.bindingGeneration, route.capability, route.major, route.providerId, route.providerDigest, route.schemaId);
  }

  private token(id: string, worker: WorkerIdentity): string {
    return createHmac('sha256', this.secret).update(`${id}:${worker.id}:${worker.generation}`).digest('hex');
  }

  private deliverClaim(attempt: Attempt, worker: WorkerIdentity): WorkClaim {
    const work = this.get(attempt.work_id);
    const spec = parse<WorkSpec>(work.spec);
    if (spec.kind === 'REPLY') {
      spec.lastChunkSeq = must(this.db.get<{ seq: string }>(`SELECT CAST(last_chunk_seq AS TEXT) AS seq
        FROM turns WHERE workspace_id=:ws AND id=?`, work.id)).seq;
    }
    const operation = this.db.get<{ operationId: string; status: string; dispatchGeneration: string; externalRef: string | null;
      target: string | null; paramsDigest: string }>(
      `SELECT id AS operationId, status, CAST(dispatch_generation AS TEXT) AS dispatchGeneration, external_ref AS externalRef,
      CASE WHEN notification_id IS NOT NULL THEN json_extract(params,'$.target') END AS target, params_digest AS paramsDigest
      FROM operations WHERE workspace_id=:ws AND work_id=?`, work.id);
    return { workId: work.id, work: spec, purpose: attempt.purpose, attemptId: attempt.id, generation: String(attempt.generation),
      expiresAt: iso(attempt.expires_at), leaseToken: this.token(attempt.id, worker), checkpointVersionId: work.checkpoint_version_id ?? undefined,
      credentialConnectorId: work.credential_connector_id ?? undefined,
      existingOperation: operation && { ...operation, externalRef: operation.externalRef ?? undefined,
        target: attempt.purpose === 'RECONCILE' && operation.target ? parse<ReplyRoute>(operation.target) : undefined } };
  }

  claim(worker: WorkerIdentity, commandId: string, routes: Route[], connectors: (route: Route) => string[], bashConnectors: string[],
    maxConcurrent: number): WorkClaim | null {
    const acquire = () => {
      const now = Date.now();
      const usage = must(this.db.get<{ total: number; background: number; workerTotal: number; workerBackground: number }>(`
        SELECT count(*) AS total, count(CASE WHEN w.lane=1 THEN 1 END) AS background,
          count(CASE WHEN a.worker_id=?1 THEN 1 END) AS workerTotal,
          count(CASE WHEN a.worker_id=?1 AND w.lane=1 THEN 1 END) AS workerBackground
        FROM attempts a JOIN work_items w ON w.workspace_id=a.workspace_id AND w.id=a.work_id
        WHERE a.workspace_id=:ws AND a.state='ACTIVE'`, worker.id));
      if (usage.workerTotal >= maxConcurrent || usage.total >= 32) return null;
      const maxLane = usage.workerBackground >= Math.max(1, maxConcurrent - 1) || usage.background >= 24 ? 0 : 1;
      const paused = this.db.header().paused;
      let candidate: { work: WorkRow; route: Route } | undefined;
      for (const route of routes) {
        const work = this.db.get<WorkRow>(`SELECT w.* FROM work_items w
          LEFT JOIN runs r ON r.workspace_id=w.workspace_id AND r.id=w.run_id
          LEFT JOIN tasks t ON t.workspace_id=r.workspace_id AND t.id=r.task_id
          WHERE w.workspace_id=:ws AND w.capability=? AND w.contract_major=? AND w.lane<=? AND w.state IN ('READY', 'RECONCILE')
          AND (w.provider_id IS NULL OR w.kind='TURN_TOOL' OR
            w.provider_id=? AND (w.provider_version=? AND w.provider_digest=? OR
            w.state='RECONCILE' AND EXISTS (SELECT 1 FROM capability_bindings b WHERE b.workspace_id=w.workspace_id
              AND b.capability=w.capability AND b.major=w.contract_major AND b.generation=w.binding_generation AND b.schema_id=?)))
          AND (w.connector_id IS NULL OR w.connector_id IN (SELECT value FROM json_each(?)))
          AND (w.kind!='TURN_TOOL' OR w.connector_id IN (SELECT value FROM json_each(?)))
          AND (w.scope_id IS NULL OR w.kind!='REPLY' OR NOT EXISTS (
            SELECT 1 FROM turns busy WHERE busy.workspace_id=w.workspace_id AND busy.scope_id=w.scope_id AND busy.status='RUNNING'))
          AND w.wake_at<=? AND (w.state='RECONCILE' OR (
            w.deadline_at>? AND w.tries<w.retry_limit AND
            (?=0 OR w.lane=0) AND (w.run_id IS NULL OR r.mode='ACTIVE' AND t.current_run_id=r.id)
            AND (w.kind!='TURN_TOOL' OR w.connector_id=? AND json_extract(w.spec,'$.resourceKey') IN (SELECT value FROM json_each(?)))
            AND NOT EXISTS (${unmetDependencies})
          )) ORDER BY w.lane, w.wake_at, w.created_at, w.id LIMIT 1`,
        route.capability, route.major, maxLane, route.providerId, route.providerVersion, route.providerDigest, route.schemaId,
        json(connectors(route)), json(bashConnectors), now, now, paused, this.bash?.connectorId ?? null, json(this.bash?.targets ?? []));
        if (work && (!candidate || work.lane < candidate.work.lane ||
          work.lane === candidate.work.lane && work.wake_at < candidate.work.wake_at)) candidate = { work, route };
      }
      if (!candidate) return null;
      const { work, route } = candidate;
      const id = randomUUID();
      const generation = work.generation + 1;
      const purpose = work.state === 'RECONCILE' ? 'RECONCILE' : 'EXECUTE';
      this.db.run('INSERT INTO attempts VALUES(:ws, ?, ?, ?, ?, ?, ?, ?, ?, \'ACTIVE\')',
        id, work.id, worker.id, worker.generation, generation, purpose, hash(this.token(id, worker)),
        purpose === 'RECONCILE' ? now + this.leaseMs : Math.min(now + this.leaseMs, work.deadline_at));
      this.db.run(`UPDATE work_items SET state='RUNNING', generation=?, attempt_id=?, tries=tries+?,
        provider_id=COALESCE(provider_id, ?), provider_version=COALESCE(provider_version, ?),
        provider_digest=COALESCE(provider_digest, ?), binding_generation=COALESCE(binding_generation, ?) WHERE workspace_id=:ws AND id=?`,
      generation, id, Number(purpose === 'EXECUTE'), route.providerId, route.providerVersion, route.providerDigest, route.bindingGeneration, work.id);
      this.onState(work, 'RUNNING');
      return id;
    };
    const attemptId = worker.kind === 'agent' ? acquire() : this.db.command(worker.id, commandId, ['work.claim'], acquire);
    if (!attemptId) return null;
    const attempt = this.attempt(attemptId);
    if (attempt.state !== 'ACTIVE' || attempt.expires_at <= Date.now()) return null;
    return this.deliverClaim(attempt, worker);
  }

  private attempt(id: string): Attempt {
    return must(this.db.get<Attempt>('SELECT * FROM attempts WHERE workspace_id=:ws AND id=?', id), 'Attempt is unavailable');
  }

  effective(worker: WorkerIdentity, reference: LeaseRef): { work: WorkRow; attempt: Attempt } {
    const attempt = this.attempt(reference.attemptId);
    const work = this.get(attempt.work_id);
    guard(attempt.state === 'ACTIVE' && attempt.worker_id === worker.id && String(attempt.instance_generation) === worker.generation &&
      attempt.expires_at > Date.now() && attempt.lease_token_hash === hash(reference.leaseToken) &&
      work.attempt_id === attempt.id && work.generation === attempt.generation, 'LEASE_STALE', 'Attempt is no longer effective');
    return { attempt, work };
  }

  leaseStillValid(attemptId: string): boolean {
    return this.attempt(attemptId).expires_at > Date.now();
  }

  renew(worker: WorkerIdentity, reference: LeaseRef) {
    return this.db.command(worker.id, reference.commandId, ['work.renew', reference], () => {
      const { work, attempt } = this.effective(worker, reference);
      const expiresAt = attempt.purpose === 'RECONCILE' ? Date.now() + this.leaseMs : Math.min(Date.now() + this.leaseMs, work.deadline_at);
      this.db.run('UPDATE attempts SET expires_at=? WHERE workspace_id=:ws AND id=?', expiresAt, attempt.id);
      return { expiresAt: iso(expiresAt) };
    });
  }

  dependenciesValid(workId: string): boolean {
    return !this.db.get(`SELECT 1 FROM work_items w WHERE w.workspace_id=:ws AND w.id=? AND EXISTS (${unmetDependencies})`, workId);
  }

  private hasTurnTools(turnId: string): boolean {
    return Boolean(this.db.get(`SELECT 1 FROM work_items WHERE workspace_id=:ws AND kind='TURN_TOOL'
      AND json_extract(spec,'$.turnId')=? LIMIT 1`, turnId));
  }

  holdUnsent(work: WorkRow, reason: string, wakeAt?: number): void {
    this.db.run('UPDATE work_items SET tries=tries-1 WHERE workspace_id=:ws AND id=?', work.id);
    this.state(work, 'WAITING', { reason, wakeAt });
  }

  releaseUnsent(connectorId: string, workerId: string): void {
    const items = this.db.all<WorkRow>(`SELECT w.* FROM work_items w
      JOIN attempts a ON a.workspace_id=w.workspace_id AND a.id=w.attempt_id
      LEFT JOIN operations o ON o.workspace_id=w.workspace_id AND o.work_id=w.id
      WHERE w.workspace_id=:ws AND w.connector_id=? AND a.worker_id=? AND a.state='ACTIVE' AND a.purpose='EXECUTE'
        AND (o.id IS NULL OR o.status='PREPARED')`, connectorId, workerId);
    for (const work of items) this.holdUnsent(work, 'RETRY');
  }

  state(work: WorkRow, state: string, updates: { reason?: string; wakeAt?: number; checkpoint?: string; result?: unknown } = {}): void {
    if (work.attempt_id) this.db.run(`UPDATE attempts SET state='CLOSED' WHERE workspace_id=:ws AND id=? AND state='ACTIVE'`, work.attempt_id);
    this.db.run(`UPDATE work_items SET state=?, attempt_id=NULL, wait_reason=?, wake_at=?, checkpoint_version_id=COALESCE(?, checkpoint_version_id),
      result=COALESCE(?, result) WHERE workspace_id=:ws AND id=?`, state, updates.reason ?? null, updates.wakeAt ?? Date.now(),
    updates.checkpoint ?? null, updates.result !== undefined ? json(updates.result) : null, work.id);
    this.onState(work, state);
  }

  stop(id: string): void {
    const work = this.get(id);
    if (['READY', 'BLOCKED', 'WAITING', 'RUNNING'].includes(work.state)) this.state(work, 'CANCELLED');
  }

  expire(workerId?: string, limit = 32): void {
    const now = Date.now();
    const expired = workerId
      ? this.db.all<Attempt>(`SELECT * FROM attempts WHERE workspace_id=:ws AND worker_id=? AND state='ACTIVE'`, workerId)
      : this.db.all<Attempt>(`SELECT * FROM attempts WHERE workspace_id=:ws AND state='ACTIVE' AND expires_at<=? ORDER BY expires_at LIMIT ?`, now, limit);
    for (const attempt of expired) {
      const current = this.db.get(`UPDATE attempts SET state='EXPIRED' WHERE workspace_id=:ws AND id=?
        AND state='ACTIVE' RETURNING id`, attempt.id);
      if (!current) continue;
      const work = this.get(attempt.work_id);
      const lostStream = work.kind === 'REPLY' && (this.hasTurnTools(work.id) || Boolean(this.db.get(
        'SELECT 1 FROM turns WHERE workspace_id=:ws AND id=? AND last_chunk_seq>0', work.id)));
      this.settleLoss(work, !lostStream, now);
    }
  }

  tick(limit = 32): void {
    this.expire(undefined, limit);
    const now = Date.now();
    for (const { id } of this.db.all<{ id: string }>(`SELECT id FROM work_items WHERE workspace_id=:ws
      AND state IN ('READY', 'WAITING', 'BLOCKED') AND deadline_at<=? ORDER BY deadline_at LIMIT ?`, now, limit)) {
      const work = this.get(id);
      if (!['READY', 'WAITING', 'BLOCKED'].includes(work.state)) continue;
      this.settleLoss(work, false, now);
    }
    this.db.run(`UPDATE work_items SET state='READY', wait_reason=NULL WHERE workspace_id=:ws AND id IN (
      SELECT id FROM work_items WHERE workspace_id=:ws AND state='WAITING' AND wait_reason IN ('TIMER', 'RETRY', 'LIMIT')
       AND wake_at<=? AND deadline_at>? ORDER BY wake_at LIMIT ?)`, Date.now(), Date.now(), limit);
  }

  private settleLoss(work: WorkRow, canResume: boolean, now: number): void {
    const decision = this.onLoss(work, canResume, now);
    if (decision === 'READY' || decision === 'FAILED') this.state(work, decision);
  }
}
