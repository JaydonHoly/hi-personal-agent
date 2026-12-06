import { randomUUID } from 'node:crypto';
import { validatePlan } from '@personal-agent/execution-sdk';
import type { Acceptance, PlanResult, PlanRun, Ref } from '@personal-agent/protocol';
import { digest, guard, iso, json, must, parse, type Store } from '../../storage/store.js';
import type { WorkQueue, WorkRow } from '../execution/queue.js';
import type { Sessions } from '../sessions/index.js';

type Revision = { objective: string; inputRefs: readonly Ref[]; constraints: string[]; acceptance: Acceptance; sourceInputId?: string };
type Task = { id: string; title: string; home_scope_id: string; origin: string; origin_event_id: string | null; current_revision_no: number;
  current_run_id: string; status: string; version: number; completed_at: number | null; archived_at: number | null };
type Run = { id: string; task_id: string; revision_no: number; mode: string; status: string; plan_digest: string | null };
const terminal = new Set(['COMPLETED', 'CANCELLED', 'FAILED']);

export class Tasks {
  constructor(private readonly db: Store, private readonly queue: WorkQueue, private readonly sessions: Sessions,
    private readonly cancelTurnTool: (work: WorkRow) => void) {}

  get(id: string): Task {
    return must(this.db.get('SELECT * FROM tasks WHERE workspace_id=:ws AND id=?', id));
  }

  private run(id: string): Run {
    return must(this.db.get('SELECT * FROM runs WHERE workspace_id=:ws AND id=?', id));
  }

  private revision(taskId: string, revisionNo: number): Revision {
    const row = must(this.db.get<{ objective: string; input_refs: string; constraints_json: string; acceptance: string; source_input_id: string | null }>(
      'SELECT * FROM task_revisions WHERE workspace_id=:ws AND task_id=? AND revision_no=?', taskId, revisionNo));
    return { objective: row.objective, inputRefs: parse(row.input_refs), constraints: parse(row.constraints_json),
      acceptance: parse(row.acceptance), sourceInputId: row.source_input_id ?? undefined };
  }

  private saveRevision(id: string, revision: number, request: Revision): void {
    this.sessions.validateRefs(request.inputRefs);
    if (request.sourceInputId) this.sessions.input(request.sourceInputId);
    this.db.run('INSERT INTO task_revisions VALUES(:ws, ?, ?, ?, ?, ?, ?, ?)', id, revision, request.objective,
      json(request.inputRefs), json(request.constraints), json(request.acceptance), request.sourceInputId ?? null);
  }

  create(request: Revision & { title: string; relatedEventId?: string }) {
    const id = randomUUID();
    const runId = randomUUID();
    const scopeId = this.sessions.createScope('task', request.title);
    const relatedEventScopeId = this.eventScope(request.relatedEventId);
    this.db.run(`INSERT INTO tasks VALUES(:ws, ?, ?, 'USER', ?, ?, 1, ?, 1, 'QUEUED', NULL, NULL)`,
      id, scopeId, request.relatedEventId ?? null, request.title, runId);
    this.saveRevision(id, 1, request);
    this.start(id, scopeId, runId, 1, request);
    return { targetId: id, version: '1', changeSeq: this.changed(this.get(id), relatedEventScopeId) };
  }

  private start(taskId: string, scopeId: string, runId: string, revisionNo: number, revision: Revision): void {
    this.db.run(`INSERT INTO runs(workspace_id, id, task_id, revision_no, mode, status)
      VALUES(:ws, ?, ?, ?, 'ACTIVE', 'QUEUED')`, runId, taskId, revisionNo);
    if (revision.sourceInputId) {
      const input = this.sessions.input(revision.sourceInputId);
      if (input.status === 'BOUND') this.sessions.link(input.id, scopeId, taskId);
      else this.sessions.bind(input.id, scopeId, taskId, false);
    }
    const { objective, inputRefs, constraints, acceptance } = revision;
    this.queue.enqueue(randomUUID(), 'agent.plan', { kind: 'PLAN', taskId, runId, revisionNo: String(revisionNo),
      objective, inputRefs, constraints, acceptance }, { scopeId, runId });
  }

  private expected(id: string, version?: string): Task {
    const task = this.get(id);
    guard(String(task.version) === version, 'STATE_CONFLICT', 'Task version has changed', String(task.version));
    return task;
  }

  replace(id: string, version: string | undefined, revisionNo?: string, revision?: Revision) {
    const task = this.expected(id, version);
    let targetRevision: number;
    if (revision) {
      targetRevision = task.current_revision_no + 1;
      this.saveRevision(id, targetRevision, revision);
    } else {
      const known = must(this.db.get<{ revision_no: number }>('SELECT revision_no FROM task_revisions WHERE workspace_id=:ws AND task_id=? AND revision_no=?', id, revisionNo!));
      targetRevision = known.revision_no;
      revision = this.revision(id, targetRevision);
    }
    const runId = randomUUID();
    this.db.run(`UPDATE tasks SET current_revision_no=?, current_run_id=?, version=version+1, status='QUEUED', completed_at=NULL, archived_at=NULL
      WHERE workspace_id=:ws AND id=?`, targetRevision, runId, id);
    this.db.run("UPDATE runs SET mode='SUPERSEDED' WHERE workspace_id=:ws AND id=?", task.current_run_id);
    this.stopUnsent(task.current_run_id);
    this.start(id, task.home_scope_id, runId, targetRevision, revision);
    const next = this.get(id);
    return { targetId: id, version: String(next.version), changeSeq: this.changed(next) };
  }

  control(id: string, expected: string | undefined, runId: string, action: string) {
    const task = this.expected(id, expected);
    guard(runId === task.current_run_id, 'STATE_CONFLICT', 'Execution is no longer current', String(task.version));
    const run = this.run(runId);
    const previous = action === 'resume' ? ['PAUSED'] : action === 'cancel' ? ['ACTIVE', 'PAUSED'] : ['ACTIVE'];
    guard(!terminal.has(run.status) && previous.includes(run.mode), 'INVALID_TRANSITION', 'Execution cannot change mode');
    const mode = action === 'resume' ? 'ACTIVE' : action === 'cancel' ? 'CANCEL_REQUESTED' : 'PAUSED';
    this.db.run('UPDATE runs SET mode=? WHERE workspace_id=:ws AND id=?', mode, runId);
    if (action !== 'resume') this.stopUnsent(runId, action === 'pause');
    this.aggregate(runId);
    const next = this.get(id);
    return { targetId: id, version: String(next.version), changeSeq: this.changed(next) };
  }

  private stopUnsent(runId: string, paused = false): void {
    const items = this.db.all<WorkRow>(`SELECT w.* FROM work_items w LEFT JOIN operations o ON o.workspace_id=w.workspace_id AND o.work_id=w.id
      WHERE w.workspace_id=:ws AND w.run_id=? AND w.kind!='REPLY' AND w.state IN ('READY','WAITING','BLOCKED','RUNNING')
        AND (o.id IS NULL OR o.status='PREPARED')`, runId);
    for (const work of items) {
      if (paused) {
        if (work.state === 'RUNNING') this.queue.state(work, 'READY');
      } else if (work.kind === 'TURN_TOOL') {
        this.cancelTurnTool(work);
      } else {
        this.db.run(`UPDATE operations SET status='RESOLVED', effect='NONE', outcome='CANCELLED' WHERE workspace_id=:ws AND work_id=? AND status='PREPARED'`, work.id);
        this.queue.stop(work.id);
      }
    }
    if (paused) return;
    for (const { id } of this.db.all<{ id: string }>(`SELECT id FROM turns WHERE workspace_id=:ws AND run_id=? AND status IN ('QUEUED','RUNNING')`, runId)) {
      this.sessions.stopTurn(id);
    }
  }

  plan(work: WorkRow, plan: PlanResult, target?: PlanRun): void {
    const run = this.run(work.run_id!);
    const task = this.get(run.task_id);
    guard(run.id === task.current_run_id && run.mode === 'ACTIVE' && !run.plan_digest,
      'STATE_CONFLICT', 'Plan no longer belongs to the current execution');
    guard(!target || target.taskId === task.id && target.runId === run.id && target.revisionNo === String(run.revision_no),
      'STATE_CONFLICT', 'Plan does not belong to this execution and revision');
    const revision = this.revision(task.id, run.revision_no);
    const outputKeys = new Set(revision.acceptance.outputs.map(output => output.key));
    const validation = validatePlan(plan, outputKeys);
    if (!validation.valid) guard(false, 'BAD_REQUEST', {
      DUPLICATE_STEP: 'Step keys must be unique',
      DUPLICATE_DEPENDENCY: 'Step dependencies must be unique',
      UNKNOWN_DEPENDENCY_OR_OUTPUT: 'Unknown step dependency or output key',
      DEPENDENCY_CYCLE: 'Plan contains a dependency cycle',
    }[validation.code]);
    const keys = new Map(plan.steps.map(step => [step.key, randomUUID() as string]));
    for (const step of plan.steps) {
      guard(step.action !== 'channel.send' && step.capability !== 'gateway.delivery' && !step.capability.startsWith('gateway.delivery.'),
        'FORBIDDEN', 'Plans cannot invoke the channel delivery route');
    }
    for (const step of plan.steps) {
      this.queue.enqueue(keys.get(step.key)!, step.capability, { ...step, kind: 'STEP', taskId: task.id, runId: run.id, revisionNo: String(run.revision_no) },
        { connectorId: step.connectorId, major: step.major, runId: run.id, scopeId: task.home_scope_id, required: step.required,
          retryLimit: step.retryLimit, state: step.dependsOn.length ? 'BLOCKED' : 'READY' });
    }
    for (const step of plan.steps) for (const parent of step.dependsOn) {
      this.db.run('INSERT INTO step_dependencies VALUES(:ws, ?, ?)', keys.get(step.key)!, keys.get(parent)!);
    }
    const dispatchLimit = plan.steps.reduce((total, step) => total + (step.connectorId ? step.retryLimit : 0), 0);
    this.db.run('UPDATE runs SET plan_digest=?, dispatch_limit=? WHERE workspace_id=:ws AND id=?', digest(plan), dispatchLimit, run.id);
  }

  onWork(work: WorkRow, state: string): void {
    if (!work.run_id || work.kind === 'REPLY') return;
    const run = this.run(work.run_id);
    if (work.kind === 'STEP' && ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(state)) {
      const downstream = this.db.all<WorkRow>(`WITH RECURSIVE failed(id) AS (
        SELECT id FROM work_items WHERE workspace_id=:ws AND run_id=? AND state IN ('FAILED','CANCELLED')
        UNION SELECT d.step_id FROM step_dependencies d JOIN failed f ON d.depends_on_step_id=f.id
          WHERE d.workspace_id=:ws
      ) SELECT w.* FROM work_items w LEFT JOIN operations o ON o.workspace_id=w.workspace_id AND o.work_id=w.id
        WHERE w.workspace_id=:ws AND w.state IN ('BLOCKED','READY','WAITING','RUNNING') AND w.id IN (SELECT id FROM failed)
        AND (o.id IS NULL OR o.status='PREPARED')`, run.id);
      for (const item of downstream) {
        if (this.queue.get(item.id).state === 'FAILED') continue;
        this.db.run(`UPDATE operations SET status='RESOLVED', effect='NONE', outcome='FAILED'
          WHERE workspace_id=:ws AND work_id=? AND status='PREPARED'`, item.id);
        this.queue.state(item, 'FAILED', { reason: 'DEPENDENCY_FAILED' });
      }
      this.db.run(`UPDATE work_items AS w SET state='READY' WHERE w.workspace_id=:ws AND w.run_id=? AND w.state='BLOCKED' AND NOT EXISTS (
        SELECT 1 FROM step_dependencies d JOIN work_items p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on_step_id
        WHERE d.workspace_id=w.workspace_id AND d.step_id=w.id AND p.state!='SUCCEEDED'
      )`, run.id);
    }
    const seq = this.db.change('run.changed', run.id, { workId: work.id, state }, work.scope_id ?? undefined);
    this.db.run('INSERT INTO execution_entries VALUES(:ws, ?, ?, ?, NULL, ?, ?, ?, ?)',
      run.id, seq, work.id, 'work.changed', 'host', json({ state }), Date.now());
    if (work.kind !== 'TURN_TOOL' || !terminal.has(run.status)) this.aggregate(run.id);
  }

  recoverTurnTool(runId: string): void {
    const { status } = this.run(runId);
    if (status === 'FAILED' || status === 'CANCELLED') this.aggregate(runId);
  }

  private hasUnsettledTurnTool(runId: string): boolean {
    return Boolean(this.db.get(`SELECT 1 FROM operations o JOIN work_items w ON w.workspace_id=o.workspace_id AND w.id=o.work_id
      WHERE w.workspace_id=:ws AND w.run_id=? AND w.kind='TURN_TOOL'
        AND o.status IN ('PREPARED','DISPATCHED','WAIT_EXTERNAL','RECONCILE') LIMIT 1`, runId));
  }

  private aggregate(id: string): void {
    const run = this.run(id);
    const task = this.get(run.task_id);
    const counts = must(this.db.get<{ running: number; ready: number; waiting: number; failed: number; user: number; blocked: number }>(
      `SELECT count(CASE WHEN state='RUNNING' THEN 1 END) AS running, count(CASE WHEN state='READY' THEN 1 END) AS ready,
        count(CASE WHEN state IN ('RECONCILE','WAITING') THEN 1 END) AS waiting,
        count(CASE WHEN required=1 AND state='FAILED' THEN 1 END) AS failed,
        count(CASE WHEN state='WAITING' AND wait_reason IN ('USER','APPROVAL') THEN 1 END) AS user,
        count(CASE WHEN state='BLOCKED' THEN 1 END) AS blocked FROM work_items WHERE workspace_id=:ws AND run_id=?
        AND kind NOT IN ('REPLY','TURN_TOOL')`, id));
    const pendingTool = this.hasUnsettledTurnTool(id);
    const outstanding = counts.running + counts.ready + counts.waiting + counts.blocked + Number(pendingTool);
    const { acceptance } = this.revision(task.id, run.revision_no);
    const fulfilled = !outstanding && run.plan_digest && !counts.failed && this.accepts(id, acceptance);
    let status = 'QUEUED';
    if (fulfilled && (!acceptance.reviewRequired || run.status === 'COMPLETED')) status = 'COMPLETED';
    else if (!outstanding && counts.failed) status = 'FAILED';
    else if (run.mode === 'CANCEL_REQUESTED' || run.mode === 'SUPERSEDED') {
      status = counts.running || counts.waiting || pendingTool ? 'CANCELLING' : 'CANCELLED';
    } else if (run.mode === 'PAUSED') status = 'PAUSED';
    else if (counts.running) status = 'RUNNING';
    else if (counts.ready) status = 'QUEUED';
    else if (fulfilled || counts.user) status = 'WAITING_USER';
    else if (counts.waiting || pendingTool) status = 'WAITING_EXTERNAL';
    else if (!outstanding) status = 'FAILED';
    if (status === run.status) return;
    this.db.run('UPDATE runs SET status=? WHERE workspace_id=:ws AND id=?', status, id);
    if (task.current_run_id !== id || task.current_revision_no !== run.revision_no) return;
    this.db.run(`UPDATE tasks SET status=?, version=version+1, completed_at=? WHERE workspace_id=:ws AND id=?`,
      status, terminal.has(status) ? Date.now() : null, task.id);
    this.changed(this.get(task.id));
  }

  private accepts(runId: string, acceptance: Acceptance): boolean {
    const required = acceptance.outputs.filter(output => output.required);
    if (!required.length) return true;
    return required.every(output => Boolean(this.db.get(`SELECT 1 FROM work_items w LEFT JOIN operations o
      ON w.workspace_id=o.workspace_id AND w.id=o.work_id WHERE w.workspace_id=:ws AND w.run_id=? AND w.state='SUCCEEDED'
      AND EXISTS (SELECT 1 FROM json_each(w.spec, '$.outputKeys') WHERE value=?)
      AND (?='receipt' AND o.status='RESOLVED' AND o.outcome='SUCCEEDED' OR ?='message' AND json_type(w.result)='text'
        OR ?='artifact' AND json_array_length(w.output_refs)>0) LIMIT 1`,
    runId, output.key, output.kind, output.kind, output.kind)));
  }

  accept(id: string, expected: string | undefined, runId: string, versions: string[]) {
    const task = this.expected(id, expected);
    for (const version of versions) must(this.db.get(`SELECT 1 FROM work_items w, json_each(w.output_refs) v
      WHERE w.workspace_id=:ws AND w.run_id=? AND w.state='SUCCEEDED' AND v.value=? LIMIT 1`, runId, version));
    guard(task.current_run_id === runId && task.status === 'WAITING_USER' &&
      this.accepts(runId, this.revision(id, task.current_revision_no).acceptance) &&
      !this.hasUnsettledTurnTool(runId) &&
      !this.db.get(`SELECT 1 FROM work_items WHERE workspace_id=:ws AND run_id=? AND kind NOT IN ('REPLY','TURN_TOOL')
        AND state NOT IN ('SUCCEEDED','FAILED','CANCELLED') LIMIT 1`, runId), 'INVALID_TRANSITION', 'Execution has no reviewable completion');
    this.db.run("UPDATE runs SET status='COMPLETED' WHERE workspace_id=:ws AND id=?", runId);
    this.db.run("UPDATE tasks SET status='COMPLETED', version=version+1, completed_at=? WHERE workspace_id=:ws AND id=?", Date.now(), id);
    const next = this.get(id);
    return { targetId: id, version: String(next.version), changeSeq: this.changed(next) };
  }

  metadata(id: string, expected: string | undefined, action: string, title?: string) {
    const task = this.expected(id, expected);
    if (action === 'rename') {
      this.db.run('UPDATE tasks SET title=? WHERE workspace_id=:ws AND id=?', title!, id);
      this.db.run('UPDATE scopes SET title=? WHERE workspace_id=:ws AND id=?', title!, task.home_scope_id);
    } else {
      guard(task.origin === 'USER' && (action === 'unarchive' ? task.archived_at !== null : terminal.has(task.status) && task.archived_at === null),
        'INVALID_TRANSITION', 'Task cannot change archive state');
      this.db.run('UPDATE tasks SET archived_at=? WHERE workspace_id=:ws AND id=?', action === 'archive' ? Date.now() : null, id);
    }
    this.db.run('UPDATE tasks SET version=version+1 WHERE workspace_id=:ws AND id=?', id);
    const next = this.get(id);
    return { targetId: id, version: String(next.version),
      changeSeq: this.changed(next, action === 'rename' ? this.eventScope(task.origin_event_id ?? undefined) : undefined) };
  }

  private eventScope(id?: string) {
    return id ? must(this.db.get<{ scopeId: string }>(
      'SELECT scope_id AS scopeId FROM events WHERE workspace_id=:ws AND id=?', id)).scopeId : undefined;
  }

  private changed(task: Task, relatedEventScopeId?: string): string {
    return this.db.change('task.changed', task.id, { status: task.status, currentRunId: task.current_run_id,
      archivedAt: task.archived_at ? iso(task.archived_at) : null,
      ...(relatedEventScopeId && { relatedEventScopeId }) }, task.home_scope_id, String(task.version));
  }
}
