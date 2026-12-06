import { randomUUID } from 'node:crypto';
import { ProtocolError, type Ref, type ReplyResult, type ReplyRoute, type ResolverResult } from '@personal-agent/protocol';
import type { BusinessInput } from '../../runtime/model.js';
import { digest, guard, iso, json, must, parse, type Store } from '../../storage/store.js';
import type { WorkQueue } from '../execution/queue.js';

export type Input = {
  id: string; principal_id: string; digest: string; received_seq: string; status: string;
  text: string; refs: string; view_id: string | null; anchor_scope_id: string | null; target: string | null;
  connector_id: string | null; reply_route: string | null; bound_scope_id: string | null; bound_task_id: string | null;
  target_issue: string | null;
  bound_workspace_id: string | null;
  bound_external_scope_id: string | null;
};
export type CrossInputLink = {
  id: string; input_id: string; target_workspace_id: string; target_scope_id: string; target_task_id: string | null;
  mode: 'resolve' | 'link';
};
export type Turn = {
  id: string; scope_id: string; reply_input_id: string; status: string; last_chunk_seq: string;
  through_input_seq: string; run_id: string | null; task_id: string | null; revision_no: number | null;
};
type Scope = { id: string; kind: 'chat' | 'event' | 'task'; title: string; last_activity_seq: string };
type View = { device_id: string; focus_scope_id: string | null; focus_seq: string; expires_at: number };

export class Sessions {
  constructor(
    private readonly db: Store,
    private readonly queue: WorkQueue,
    private readonly delivery: (turnId: string, route: ReplyRoute, result: ReplyResult) => void,
    private readonly artifactVersion: (id: string) => { artifactId: string },
    private readonly stopTurnTools: (turnId: string) => void,
  ) {}

  scope(id: string): Scope {
    return must(this.db.get(`SELECT id, kind, title, CAST(last_activity_seq AS TEXT) AS last_activity_seq
      FROM scopes WHERE workspace_id=:ws AND id=? AND deleted_at IS NULL`, id));
  }

  createScope(kind: Scope['kind'], title: string): string {
    const id = randomUUID();
    const seq = kind === 'chat' ? this.db.change('conversation.changed', id, { title, state: 'ACTIVE' }, id) : this.db.header().seq;
    this.db.run('INSERT INTO scopes VALUES(:ws, ?, ?, ?, ?, NULL)', id, kind, title, seq);
    return id;
  }

  input(id: string): Input {
    return must(this.findInput(id));
  }

  private findInput(id: string): Input | undefined {
    return this.db.get(`SELECT *, CAST(received_seq AS TEXT) AS received_seq FROM inputs
      WHERE workspace_id=:ws AND id=?`, id);
  }

  inputStatus(id: string) {
    const input = this.input(id);
    return { inputId: id, status: input.status, receivedSeq: input.received_seq,
      boundScopeId: input.bound_scope_id ?? input.bound_external_scope_id ?? undefined, boundTaskId: input.bound_task_id ?? undefined,
      boundWorkspaceId: input.bound_workspace_id ?? undefined,
      targetIssue: input.target_issue ?? undefined,
      ...(input.status === 'NEEDS_TARGET' && this.pendingResolution(id) ? { linkState: 'PENDING' } : {}) };
  }

  inputContent(id: string) {
    const row = this.input(id);
    return { ...this.inputStatus(id), text: row.text, refs: parse<Ref[]>(row.refs) };
  }

  validateRefs(refs: readonly Ref[]): void {
    for (const ref of refs) {
      if (ref.kind === 'input') this.input(ref.id);
      else if (ref.kind === 'event') must(this.db.get('SELECT id FROM events WHERE workspace_id=:ws AND id=?', ref.id));
      else if (ref.kind === 'task') must(this.db.get('SELECT id FROM tasks WHERE workspace_id=:ws AND id=?', ref.id));
      else {
        guard(ref.versionId && this.artifactVersion(ref.versionId).artifactId === ref.id, 'NOT_FOUND', 'Artifact version is unavailable');
      }
    }
  }

  browserInput(principalId: string, deviceId: string, request: BusinessInput, epoch?: string) {
    const old = this.findInput(request.inputId);
    const requestDigest = digest({ deviceId, request });
    if (old) {
      guard(old.principal_id === principalId && old.digest === requestDigest, 'IDEMPOTENCY_CONFLICT', 'Input identity has different content');
      return { inputId: old.id, status: 'RECEIVED', receivedSeq: old.received_seq };
    }
    this.db.verifyEpoch(epoch);
    this.viewFor(deviceId, request.viewId);
    const targetIssue = this.intakeIssue(request.refs, request.target?.scopeId ?? request.focus.scopeId);
    const admission = this.admit(request.inputId, principalId, request.text, request.refs, requestDigest,
      { viewId: request.viewId, focus: request.focus, target: request.target });
    if (targetIssue) this.needsTarget(this.input(admission.inputId), targetIssue);
    return admission;
  }

  channelInput(principalId: string, request: { sourceMessageKey: string; replyRoute: ReplyRoute; text: string; refs: readonly Ref[] }) {
    const { connectorId } = request.replyRoute;
    const requestDigest = digest({ principalId, request });
    const prior = this.db.get<{ id: string; received_seq: string; digest: string }>(`SELECT id, CAST(received_seq AS TEXT) AS received_seq, digest
      FROM inputs WHERE workspace_id=:ws AND connector_id=? AND source_message_key=?`, connectorId, request.sourceMessageKey);
    if (prior) {
      guard(prior.digest === requestDigest, 'IDEMPOTENCY_CONFLICT', 'Source message key has different content');
      return { kind: 'duplicate' as const, inputId: prior.id, receivedSeq: prior.received_seq };
    }
    const targetIssue = this.intakeIssue(request.refs);
    const { inputId, receivedSeq } = this.admit(randomUUID(), principalId, request.text, request.refs, requestDigest,
      request);
    if (targetIssue) this.needsTarget(this.input(inputId), targetIssue);
    return { kind: 'committed' as const, inputId, receivedSeq };
  }

  private intakeIssue(refs: readonly Ref[], scopeId?: string | null): string | undefined {
    try {
      if (scopeId) this.scope(scopeId);
      this.validateRefs(refs);
    } catch (error) {
      if (!(error instanceof ProtocolError && error.code === 'NOT_FOUND')) throw error;
      return 'SCOPE_OR_REFERENCE_UNAVAILABLE';
    }
  }

  private admit(id: string, principalId: string, text: string, refs: readonly Ref[], requestDigest: string,
    source: Pick<BusinessInput, 'viewId' | 'focus' | 'target'> | { replyRoute: ReplyRoute; sourceMessageKey: string }) {
    const browser = 'viewId' in source ? source : undefined;
    const channel = 'replyRoute' in source ? source : undefined;
    const anchor = browser?.focus.scopeId ?? null;
    const receivedSeq = this.db.change('input.changed', id, { status: 'RECEIVED' }, browser?.target?.scopeId ?? anchor ?? undefined);
    this.db.run(`INSERT INTO inputs(workspace_id, id, principal_id, view_id, anchor_scope_id, anchor_focus_seq, target,
      connector_id, source_message_key, reply_route, refs, text, received_seq, status, digest)
      VALUES(:ws, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RECEIVED', ?)`,
    id, principalId, browser?.viewId ?? null, anchor, browser?.focus.focusSeq ?? null, browser?.target ? json(browser.target) : null,
    channel?.replyRoute.connectorId ?? null, channel?.sourceMessageKey ?? null, channel ? json(channel.replyRoute) : null,
    json(refs), text, receivedSeq, requestDigest);
    this.queue.enqueue(id, 'agent.resolve', { kind: 'RESOLVE_INPUT', inputId: id, text, refs, anchorScopeId: anchor ?? undefined },
      { lane: 0, state: anchor || browser?.target ? 'BLOCKED' : 'READY' });
    return { inputId: id, status: 'RECEIVED', receivedSeq };
  }

  resolveKnown(limit: number): void {
    const rows = this.db.all<{ id: string }>(`SELECT id FROM inputs WHERE workspace_id=:ws AND status='RECEIVED'
      AND (anchor_scope_id IS NOT NULL OR target IS NOT NULL) ORDER BY received_seq LIMIT ?`, limit);
    for (const { id } of rows) {
      const input = this.input(id);
      const target = input.target ? parse<NonNullable<BusinessInput['target']>>(input.target) : null;
      const scopeId = target?.scopeId ?? input.anchor_scope_id!;
      const scope = this.db.get<Scope>('SELECT id, kind FROM scopes WHERE workspace_id=:ws AND id=? AND deleted_at IS NULL', scopeId);
      const task = target?.taskId || target?.expectedVersion ? this.db.get<{ version: string; home_scope_id: string }>(
        `SELECT CAST(version AS TEXT) AS version, home_scope_id FROM tasks WHERE workspace_id=:ws AND home_scope_id=?
          AND (? IS NULL OR id=?)`, scopeId, target?.taskId ?? null, target?.taskId ?? null) : null;
      if (!scope || (target?.taskId || target?.expectedVersion) && (!task ||
        target?.expectedVersion && target.expectedVersion !== task.version)) {
        this.needsTarget(input, task ? 'TARGET_VERSION_CHANGED' : 'SCOPE_OR_REFERENCE_UNAVAILABLE');
      } else {
        this.bind(id, scopeId, target?.taskId);
      }
    }
  }

  resolvedByWorker(inputId: string, result: Exclude<ResolverResult, { kind: 'task' }>): void {
    const input = this.input(inputId);
    if (result.kind === 'needs_target') {
      this.needsTarget(input);
      return;
    }
    if (input.reply_route) {
      const route = parse<ReplyRoute>(input.reply_route);
      const key = digest([route.conversationRef, route.threadRef ?? null]);
      const prior = this.db.get<{ scope_id: string }>(`SELECT c.scope_id FROM channel_threads c
        JOIN scopes s ON s.workspace_id=c.workspace_id AND s.id=c.scope_id AND s.deleted_at IS NULL
        WHERE c.workspace_id=:ws AND c.connector_id=? AND c.thread_key=?`, route.connectorId, key);
      const scopeId = prior?.scope_id ?? this.createScope('chat', input.text.slice(0, 80));
      this.db.run(`INSERT INTO channel_threads VALUES(:ws, ?, ?, ?)
        ON CONFLICT(workspace_id, connector_id, thread_key) DO UPDATE SET scope_id=excluded.scope_id`, route.connectorId, key, scopeId);
      this.bind(inputId, scopeId);
      return;
    }
    this.bind(inputId, result.kind === 'scope' ? result.scopeId : this.createScope('chat', input.text.slice(0, 80)));
  }

  needsTarget(input: Input, targetIssue?: string): void {
    if (input.status !== 'RECEIVED') return;
    this.db.run("UPDATE inputs SET status='NEEDS_TARGET', target_issue=? WHERE workspace_id=:ws AND id=?", targetIssue ?? null, input.id);
    this.queue.stop(input.id);
    this.db.change('input.changed', input.id, { status: 'NEEDS_TARGET', targetIssue });
  }

  bind(inputId: string, scopeId: string, taskId?: string, reply = true): string {
    const input = this.input(inputId);
    guard(input.status !== 'BOUND', 'INVALID_TRANSITION', 'Input already has an original scope');
    guard(!this.pendingResolution(inputId), 'STATE_CONFLICT', 'Input already has a pending cross-workspace resolution');
    const scope = this.scope(scopeId);
    const task = taskId || scope.kind === 'task' ? must(this.db.get<{ id: string; current_revision_no: number; current_run_id: string }>(
      `SELECT id, current_revision_no, current_run_id FROM tasks WHERE workspace_id=:ws AND home_scope_id=?
        AND (? IS NULL OR id=?)`, scopeId, taskId ?? null, taskId ?? null)) : null;
    this.db.run("UPDATE inputs SET status='BOUND', bound_scope_id=?, bound_task_id=?, target_issue=NULL WHERE workspace_id=:ws AND id=?",
      scopeId, task?.id ?? null, inputId);
    this.queue.stop(inputId);
    const seq = this.db.change('input.changed', inputId, { status: 'BOUND', boundScopeId: scopeId, boundTaskId: task?.id }, scopeId);
    this.timeline(scopeId, 'input', inputId);
    if (reply) {
      const turnId = randomUUID();
      const deadlineAt = Date.now() + 15 * 60_000;
      this.db.run(`INSERT INTO turns(workspace_id, id, scope_id, reply_input_id, through_input_seq, status, task_id,
        revision_no, run_id, deadline_at) VALUES(:ws, ?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?)`,
      turnId, scopeId, inputId, input.received_seq, task?.id ?? null, task?.current_revision_no ?? null, task?.current_run_id ?? null, deadlineAt);
      this.timeline(scopeId, 'turn', turnId);
      this.queue.enqueue(turnId, 'agent.reply',
        { kind: 'REPLY', turnId, scopeId, inputId, text: input.text, throughInputSeq: input.received_seq, lastChunkSeq: '0' },
        { lane: 0, scopeId, runId: task?.current_run_id, deadlineAt });
      this.db.change('turn.changed', turnId, { status: 'QUEUED' }, scopeId);
    }
    return seq;
  }

  link(inputId: string, scopeId: string, taskId?: string): string {
    this.input(inputId);
    this.scope(scopeId);
    if (taskId) must(this.db.get('SELECT id FROM tasks WHERE workspace_id=:ws AND id=? AND home_scope_id=?', taskId, scopeId));
    const prior = this.db.get<{ seq: string }>(`SELECT CAST(seq AS TEXT) AS seq FROM timeline_entries WHERE workspace_id=:ws
      AND scope_id=? AND kind='input.link' AND record_id=?`, scopeId, inputId);
    return prior?.seq ?? this.timeline(scopeId, 'input.link', inputId, { taskId });
  }

  private pendingResolution(inputId: string): boolean {
    return Boolean(this.db.get(`SELECT id FROM outgoing_input_links WHERE workspace_id=:ws AND input_id=?
      AND state='PENDING' AND mode='resolve'`, inputId));
  }

  queueCrossLink(inputId: string, target: { workspaceId: string; scopeId: string; taskId?: string }, mode: CrossInputLink['mode']) {
    const input = this.input(inputId);
    if (mode === 'resolve') {
      guard(input.status === 'NEEDS_TARGET', 'INVALID_TRANSITION', 'Input does not need target selection');
      guard(!this.pendingResolution(inputId), 'STATE_CONFLICT', 'Input already has a pending cross-workspace resolution');
    }
    const linkId = randomUUID();
    this.db.run(`INSERT INTO outgoing_input_links VALUES(:ws, ?, ?, ?, ?, ?, ?, 'PENDING', ?, NULL)`,
      linkId, inputId, target.workspaceId, target.scopeId, target.taskId ?? null, mode, Date.now());
    const changeSeq = this.db.change('input.changed', inputId, { status: input.status, linkId, linkState: 'PENDING' });
    return { targetId: inputId, linkId, status: 'ACCEPTED', changeSeq };
  }

  pendingCrossLinks(epochs: Record<string, string>): CrossInputLink[] {
    return this.db.all<CrossInputLink>(`SELECT l.id, l.input_id, l.target_workspace_id, l.target_scope_id, l.target_task_id, l.mode
      FROM json_each(?) AS target JOIN outgoing_input_links l ON l.target_workspace_id=target.key
      WHERE l.workspace_id=:ws AND (l.state='PENDING' OR l.state='LINKED' AND l.target_epoch IS NOT target.value)
      ORDER BY l.created_at, l.id LIMIT 8`, json(epochs));
  }

  receiveCrossLink(originWorkspaceId: string, link: CrossInputLink): string | null {
    const prior = this.db.get<{ task_id: string | null }>('SELECT task_id FROM incoming_input_links WHERE workspace_id=:ws AND id=?', link.id);
    if (prior) return prior.task_id;
    guard(link.target_workspace_id === this.db.workspaceId, 'FORBIDDEN', 'Reference belongs to another destination workspace');
    const scope = this.scope(link.target_scope_id);
    const task = link.target_task_id || scope.kind === 'task'
      ? must(this.db.get<{ id: string }>(`SELECT id FROM tasks WHERE workspace_id=:ws AND home_scope_id=?
        AND (? IS NULL OR id=?)`, scope.id, link.target_task_id, link.target_task_id))
      : null;
    this.db.run('INSERT INTO incoming_input_links VALUES(:ws, ?, ?, ?, ?, ?)',
      link.id, originWorkspaceId, link.input_id, link.target_scope_id, task?.id ?? null);
    this.timeline(link.target_scope_id, 'input.link', link.id, { sourceWorkspaceId: originWorkspaceId, sourceInputId: link.input_id });
    return task?.id ?? null;
  }

  finishCrossLink(id: string, confirmed: boolean, targetEpoch: string, taskId?: string | null): void {
    const link = this.db.get<CrossInputLink & { state: string }>(`SELECT * FROM outgoing_input_links WHERE workspace_id=:ws AND id=?
      AND (state='PENDING' OR state='LINKED' AND target_epoch IS NOT ?)`, id, targetEpoch);
    if (!link) return;
    const state = confirmed ? 'LINKED' : 'TARGET_UNAVAILABLE';
    this.db.run('UPDATE outgoing_input_links SET state=?, target_epoch=? WHERE workspace_id=:ws AND id=?',
      !confirmed && link.state === 'LINKED' ? 'LINKED' : state, targetEpoch, id);
    if (link.mode === 'resolve') {
      if (confirmed) this.db.run(`UPDATE inputs SET status='BOUND', bound_workspace_id=?, bound_external_scope_id=?, bound_task_id=?,
        target_issue=NULL WHERE workspace_id=:ws AND id=?`, link.target_workspace_id, link.target_scope_id, taskId ?? null, link.input_id);
      else this.db.run('UPDATE inputs SET target_issue=? WHERE workspace_id=:ws AND id=?', state, link.input_id);
    }
    this.db.change('input.changed', link.input_id, { ...this.inputStatus(link.input_id), linkId: id, linkState: state });
  }

  private timeline(scopeId: string, kind: string, recordId: string, data: Record<string, unknown> = {}): string {
    const seq = this.db.change('timeline.added', recordId, { kind, recordId, ...data }, scopeId);
    this.db.run('INSERT INTO timeline_entries VALUES(:ws, ?, ?, ?, ?)', scopeId, seq, kind, recordId);
    this.db.run('UPDATE scopes SET last_activity_seq=? WHERE workspace_id=:ws AND id=?', seq, scopeId);
    return seq;
  }

  turn(id: string): Turn {
    return must(this.db.get(`SELECT id, scope_id, reply_input_id, status, CAST(last_chunk_seq AS TEXT) AS last_chunk_seq,
      CAST(through_input_seq AS TEXT) AS through_input_seq, run_id, task_id, revision_no FROM turns WHERE workspace_id=:ws AND id=?`, id));
  }

  turnStatus(id: string, status: string): string {
    this.db.run('UPDATE turns SET status=? WHERE workspace_id=:ws AND id=?', status, id);
    return this.publishTurnChange(id);
  }

  publishTurnChange(id: string): string {
    const turn = this.turn(id);
    return this.db.change('turn.changed', id, { status: turn.status, lastChunkSeq: turn.last_chunk_seq }, turn.scope_id);
  }

  agentContext(turnId: string) {
    const turn = this.turn(turnId);
    const input = this.input(turn.reply_input_id);
    const rows = this.db.all<{ id: string; text: string; replyId: string | null; reply: string | null }>(`
      SELECT i.id, i.text, t.id AS replyId, t.final_text AS reply
      FROM inputs i LEFT JOIN turns t ON t.workspace_id=i.workspace_id AND t.reply_input_id=i.id
        AND t.scope_id=i.bound_scope_id AND t.status='COMPLETED'
      WHERE i.workspace_id=:ws AND i.bound_scope_id=? AND i.received_seq<?
      ORDER BY i.received_seq DESC LIMIT 24`, turn.scope_id, turn.through_input_seq);
    const history: { role: 'user' | 'assistant'; id: string; content: string }[] = [];
    let remaining = 48 * 1024;
    for (const row of rows) {
      remaining -= Buffer.byteLength(row.text) + Buffer.byteLength(row.reply ?? '');
      if (remaining < 0) break;
      if (row.replyId !== null && row.reply !== null) history.push({ role: 'assistant', id: row.replyId, content: row.reply });
      history.push({ role: 'user', id: row.id, content: row.text });
    }
    return { input: { id: input.id, text: input.text }, history: history.reverse() };
  }

  stopTurn(id: string): string {
    const turn = this.turn(id);
    guard(turn.status === 'QUEUED' || turn.status === 'RUNNING', 'INVALID_TRANSITION', 'Turn is already sealed');
    this.queue.stop(id);
    this.stopTurnTools(id);
    return this.turnStatus(id, 'STOPPED');
  }

  chunk(id: string, seq: string, text: string): string {
    const turn = this.turn(id);
    const prior = this.db.get<{ text: string }>('SELECT text FROM turn_chunks WHERE workspace_id=:ws AND turn_id=? AND seq=?', id, seq);
    if (prior) {
      guard(prior.text === text, 'IDEMPOTENCY_CONFLICT', 'Chunk sequence has different content');
      return seq;
    }
    guard(turn.status === 'RUNNING' && BigInt(seq) === BigInt(turn.last_chunk_seq) + 1n,
      'STATE_CONFLICT', 'Turn is sealed or chunk is out of order', turn.last_chunk_seq);
    this.db.run('INSERT INTO turn_chunks VALUES(:ws, ?, ?, ?)', id, seq, text);
    this.db.run('UPDATE turns SET last_chunk_seq=? WHERE workspace_id=:ws AND id=?', seq, id);
    this.db.change('turn.chunk', id, { turnId: id, chunkSeq: seq, text }, turn.scope_id);
    return seq;
  }

  finishTurn(id: string, result: ReplyResult): void {
    const turn = this.turn(id);
    guard(turn.status === 'RUNNING', 'STATE_CONFLICT', 'Turn has already been sealed');
    for (const version of result.artifactVersionIds) this.artifactVersion(version);
    this.db.run('UPDATE turns SET final_text=? WHERE workspace_id=:ws AND id=?', result.text, id);
    this.turnStatus(id, 'COMPLETED');
    const { reply_route: replyRoute } = this.input(turn.reply_input_id);
    if (replyRoute) this.delivery(id, parse(replyRoute), result);
  }

  mutateChat(id: string, title?: string): string {
    guard(this.scope(id).kind === 'chat', 'INVALID_TRANSITION', 'Scope is not a conversation');
    if (title === undefined) this.db.run('UPDATE scopes SET deleted_at=? WHERE workspace_id=:ws AND id=?', Date.now(), id);
    else this.db.run('UPDATE scopes SET title=? WHERE workspace_id=:ws AND id=?', title, id);
    return this.db.change('conversation.changed', id, { state: title === undefined ? 'DELETED' : 'ACTIVE', title }, id);
  }

  private viewFor(deviceId: string, id: string): View | undefined {
    const view = this.db.get<View>(`SELECT device_id, focus_scope_id, CAST(focus_seq AS TEXT) AS focus_seq, expires_at
      FROM client_views WHERE workspace_id=:ws AND id=?`, id);
    guard(!view || view.device_id === deviceId, 'NOT_FOUND', 'View is unavailable');
    return view;
  }

  view(deviceId: string, id: string) {
    const row = this.viewFor(deviceId, id);
    return row && row.expires_at > Date.now() ? {
      focusScopeId: row.focus_scope_id, focusSeq: row.focus_seq, expiresAt: iso(row.expires_at),
    } : null;
  }

  focus(deviceId: string, id: string, focusScopeId: string | null, focusSeq: string, epoch?: string) {
    const old = this.viewFor(deviceId, id);
    if (!(old?.focus_seq === focusSeq && old.focus_scope_id === focusScopeId)) this.db.verifyEpoch(epoch);
    else if (epoch !== this.db.header().epoch) {
      return { focusScopeId: old.focus_scope_id, focusSeq: old.focus_seq, expiresAt: iso(old.expires_at) };
    }
    if (old && BigInt(focusSeq) < BigInt(old.focus_seq)) {
      return { focusScopeId: old.focus_scope_id, focusSeq: old.focus_seq, expiresAt: iso(old.expires_at) };
    }
    guard(!old || old.focus_seq !== focusSeq || old.focus_scope_id === focusScopeId, 'STATE_CONFLICT', 'Focus sequence has a different scope', old?.focus_seq);
    if (focusScopeId) this.scope(focusScopeId);
    const expiresAt = Date.now() + 60_000;
    this.db.run(`INSERT INTO client_views VALUES(:ws, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id, id)
      DO UPDATE SET focus_scope_id=excluded.focus_scope_id, focus_seq=excluded.focus_seq, expires_at=excluded.expires_at`,
    id, deviceId, focusScopeId, focusSeq, expiresAt);
    if (!old || old.focus_seq !== focusSeq) this.db.change('workspace.view.changed', id, { focusScopeId, focusSeq }, focusScopeId ?? undefined);
    return { focusScopeId, focusSeq, expiresAt: iso(expiresAt) };
  }

  snapshot(scopeId: string, before: string, limit: number, throughInputSeq?: string) {
    const { id, kind, title } = this.scope(scopeId);
    const rows = this.db.all<{ seq: string; kind: string; recordId: string; summary: string | null; lastChunkSeq: string | null;
      sourceWorkspaceId: string | null; sourceInputId: string | null }>(
      `SELECT CAST(t.seq AS TEXT) AS seq, t.kind, t.record_id AS recordId, COALESCE(i.text, r.final_text, r.status) AS summary,
      CAST(r.last_chunk_seq AS TEXT) AS lastChunkSeq, e.source_workspace_id AS sourceWorkspaceId, e.source_input_id AS sourceInputId
      FROM timeline_entries t LEFT JOIN inputs i ON i.workspace_id=t.workspace_id AND i.id=t.record_id
      LEFT JOIN turns r ON r.workspace_id=t.workspace_id AND r.id=t.record_id
      LEFT JOIN incoming_input_links e ON e.workspace_id=t.workspace_id AND e.id=t.record_id
      WHERE t.workspace_id=:ws AND t.scope_id=? AND t.seq<? AND
        (? IS NULL OR COALESCE(CASE t.kind WHEN 'input' THEN i.received_seq WHEN 'turn' THEN r.through_input_seq+1 END, t.seq)
          <= CAST(? AS INTEGER))
      ORDER BY t.seq DESC LIMIT ?`, scopeId, before, throughInputSeq ?? null, throughInputSeq ?? null, limit + 1);
    const items = rows.slice(0, limit).map(({ lastChunkSeq, sourceWorkspaceId, sourceInputId, ...item }) => ({
      ...item, contentRef: lastChunkSeq && lastChunkSeq !== '0' ? { kind: 'turn.chunks', turnId: item.recordId, lastChunkSeq } :
        sourceWorkspaceId && sourceInputId ? { kind: 'input', workspaceId: sourceWorkspaceId, inputId: sourceInputId } : undefined,
    }));
    const taskId = kind === 'task' ? must(this.db.get<{ id: string }>(
      'SELECT id FROM tasks WHERE workspace_id=:ws AND home_scope_id=?', id)).id : undefined;
    const eventId = kind === 'event' ? must(this.db.get<{ id: string }>(
      'SELECT id FROM events WHERE workspace_id=:ws AND scope_id=?', id)).id : undefined;
    return { scope: { id, kind, title, state: 'ACTIVE', taskId, eventId }, timeline: items, asOfSeq: this.db.header().seq,
      nextSeq: rows.length > limit ? items.at(-1)!.seq : null };
  }

  chunks(id: string, before: string, limit: number) {
    const turn = this.turn(id);
    this.scope(turn.scope_id);
    const rows = this.db.all<{ chunkSeq: string; text: string }>(`SELECT CAST(seq AS TEXT) AS chunkSeq, text FROM turn_chunks
      WHERE workspace_id=:ws AND turn_id=? AND seq<? ORDER BY seq DESC LIMIT ?`, id, before, limit + 1);
    const items = rows.slice(0, limit);
    return { turnId: id, lastChunkSeq: turn.last_chunk_seq, status: turn.status, items, asOfSeq: this.db.header().seq,
      nextSeq: rows.length > limit ? items.at(-1)!.chunkSeq : null };
  }
}
