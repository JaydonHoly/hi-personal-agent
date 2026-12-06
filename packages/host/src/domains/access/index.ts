import { randomUUID } from 'node:crypto';
import { guard, json, must, parse, type Store } from '../../storage/store.js';

type GrantRequest = { connectorId: string; resourceScope: string; actions: string[]; limits: { maxDispatches?: number }; expiresAt: string };
type Grant = { id: string; connector_id: string; resource_scope: string; actions: string; limits: string; expires_at: number; version: number };
type Approval = { id: string; operation_id: string; params_digest: string; expires_at: number; decision: 'APPROVED' | 'REJECTED' | null };

export class Access {
  constructor(private readonly db: Store) {}

  grant(connectorId: string, resource: string | null, action: string): string | undefined {
    return this.grantFor(connectorId, resource, action)?.id;
  }

  private grantFor(connectorId: string, resource: string | null, action: string): Grant | undefined {
    for (const row of this.db.all<Grant>(`SELECT * FROM grants WHERE workspace_id=:ws AND connector_id=?
      AND resource_scope IN ('*', ?) AND revoked_at IS NULL AND expires_at>? ORDER BY expires_at, id`, connectorId, resource, Date.now())) {
      if (!parse<string[]>(row.actions).includes(action)) continue;
      const { maxDispatches } = parse<GrantRequest['limits']>(row.limits);
      if (maxDispatches !== undefined) {
        const { used } = must(this.db.get<{ used: number }>(`SELECT count(*) AS used FROM operation_dispatches
          WHERE workspace_id=:ws AND grant_id=?`, row.id));
        if (used >= maxDispatches) continue;
      }
      return row;
    }
  }

  uiMountExpiresAt(connectorId: string, objectId: string, extensionId: string): number | undefined {
    return this.grantFor(connectorId, objectId, `ui.mount:${extensionId}`)?.expires_at;
  }

  put(id: string | undefined, expectedVersion: string | undefined, request: GrantRequest) {
    const grantId = id ?? randomUUID();
    const expires = Date.parse(request.expiresAt);
    guard(expires > Date.now(), 'BAD_REQUEST', 'Grant expiry must be in the future');
    let version = 1;
    if (id) {
      const old = must(this.db.get<Grant>('SELECT * FROM grants WHERE workspace_id=:ws AND id=? AND revoked_at IS NULL', id));
      guard(expectedVersion === String(old.version), 'STATE_CONFLICT', 'Grant version has changed', String(old.version));
      version = old.version + 1;
    }
    this.db.run(`INSERT INTO grants VALUES(:ws, ?, ?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT(workspace_id, id) DO UPDATE SET connector_id=excluded.connector_id, resource_scope=excluded.resource_scope,
      actions=excluded.actions, limits=excluded.limits, expires_at=excluded.expires_at, version=excluded.version`,
    grantId, request.connectorId, request.resourceScope, json(request.actions), json(request.limits), expires, version);
    const changeSeq = this.db.change('access.changed', grantId, { status: 'ACTIVE' }, undefined, String(version));
    this.db.run(`UPDATE work_items SET state='READY', wait_reason=NULL, wake_at=? WHERE workspace_id=:ws
      AND state='WAITING' AND wait_reason='APPROVAL' AND connector_id=?`, Date.now(), request.connectorId);
    return { targetId: grantId, version: String(version), changeSeq };
  }

  revoke(id: string, expectedVersion?: string) {
    const old = must(this.db.get<Grant>('SELECT * FROM grants WHERE workspace_id=:ws AND id=? AND revoked_at IS NULL', id));
    guard(expectedVersion === String(old.version), 'STATE_CONFLICT', 'Grant version has changed', String(old.version));
    const version = String(old.version + 1);
    this.db.run('UPDATE grants SET revoked_at=?, version=? WHERE workspace_id=:ws AND id=?', Date.now(), version, id);
    return { targetId: id, version, changeSeq: this.db.change('access.changed', id, { status: 'REVOKED' }, undefined, version) };
  }

  approval(operationId: string, paramsDigest: string, deadlineAt: number): Approval {
    const prior = this.db.get<Approval>('SELECT * FROM approvals WHERE workspace_id=:ws AND operation_id=?', operationId);
    if (prior) return prior;
    const id = randomUUID();
    this.db.run('INSERT INTO approvals VALUES(:ws, ?, ?, ?, ?, NULL)', id, operationId, paramsDigest, deadlineAt);
    this.db.change('access.changed', id, { status: 'PENDING', operationId });
    return { id, operation_id: operationId, params_digest: paramsDigest, expires_at: deadlineAt, decision: null };
  }

  decide(id: string, approve: boolean, operationId: string, paramsDigest: string) {
    const row = must(this.db.get<Approval>('SELECT * FROM approvals WHERE workspace_id=:ws AND id=?', id));
    const operation = must(this.db.get<{ work_id: string; status: string }>('SELECT work_id, status FROM operations WHERE workspace_id=:ws AND id=?', operationId));
    guard(operation.status === 'PREPARED' && !row.decision && row.expires_at > Date.now() &&
      row.operation_id === operationId && row.params_digest === paramsDigest, 'STATE_CONFLICT', 'Approval is no longer pending for this operation');
    const status = approve ? 'APPROVED' : 'REJECTED';
    this.db.run('UPDATE approvals SET decision=? WHERE workspace_id=:ws AND id=?', status, id);
    this.db.run(`UPDATE work_items SET state='READY', wait_reason=NULL, wake_at=? WHERE workspace_id=:ws
      AND id=? AND state='WAITING' AND wait_reason='APPROVAL'`, Date.now(), operation.work_id);
    return { targetId: id, changeSeq: this.db.change('access.changed', id, { status, operationId }) };
  }
}
