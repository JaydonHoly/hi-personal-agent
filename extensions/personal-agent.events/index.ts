import { randomUUID } from 'node:crypto';
import type { AdvanceCheckpoint, Checkpoint, CheckpointKey } from '@personal-agent/protocol';
import { guard, iso, must, type Store } from '../../apps/host/src/storage/store.js';
import type { Sessions } from '../personal-agent.sessions/index.js';

type EventRow = { id: string; scope_id: string; version: number; read_at: number | null; disposition: string; payload_ref: string };
type Observation = { sourceKey: string; occurredAt: string; payloadRef: string };

export class Events {
  constructor(private readonly db: Store, private readonly sessions: Sessions) {}

  observe(connectorId: string, observations: Observation[]) {
    return observations.map(item => {
      const prior = this.db.get<EventRow>('SELECT * FROM events WHERE workspace_id=:ws AND connector_id=? AND source_key=?',
        connectorId, item.sourceKey);
      if (prior && prior.payload_ref === item.payloadRef) return { eventId: prior.id, scopeId: prior.scope_id };
      const id = prior?.id ?? randomUUID();
      const scopeId = prior?.scope_id ?? this.sessions.createScope('event', item.sourceKey.slice(0, 80));
      const version = (prior?.version ?? 0) + 1;
      this.db.run(`INSERT INTO events(workspace_id, id, scope_id, connector_id, source_key, occurred_at, payload_ref)
        VALUES(:ws, ?, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id, id) DO UPDATE SET
        payload_ref=excluded.payload_ref, version=version+1`, id, scopeId, connectorId, item.sourceKey, Date.parse(item.occurredAt), item.payloadRef);
      const seq = this.db.change('event.changed', id, { disposition: prior?.disposition ?? 'INFORMATIONAL' }, scopeId, String(version));
      this.db.run('UPDATE scopes SET last_activity_seq=? WHERE workspace_id=:ws AND id=?', seq, scopeId);
      return { eventId: id, scopeId };
    });
  }

  disposition(id: string, action: string, version?: string) {
    const event = must(this.db.get<EventRow>('SELECT * FROM events WHERE workspace_id=:ws AND id=?', id));
    if (action === 'event.read' && event.read_at) return { targetId: id, version: String(event.version) };
    if (action === 'event.dismiss') {
      guard(String(event.version) === version, 'STATE_CONFLICT', 'Event version has changed', String(event.version));
      guard(['INFORMATIONAL', 'PENDING'].includes(event.disposition), 'INVALID_TRANSITION', 'Event is already closed');
      this.db.run("UPDATE events SET disposition='DISMISSED', version=version+1 WHERE workspace_id=:ws AND id=?", id);
    } else {
      this.db.run('UPDATE events SET read_at=?, version=version+1 WHERE workspace_id=:ws AND id=?', Date.now(), id);
    }
    const nextVersion = String(event.version + 1);
    return { targetId: id, version: nextVersion, changeSeq: this.db.change('event.changed', id,
      { disposition: action === 'event.dismiss' ? 'DISMISSED' : event.disposition, read: action === 'event.read' || Boolean(event.read_at) },
      event.scope_id, nextVersion) };
  }

  checkpoint(key: CheckpointKey): Checkpoint | null {
    const row = this.db.get<{ cursor: string; version: string; updated_at: number }>(`SELECT cursor, CAST(version AS TEXT) AS version, updated_at
      FROM channel_checkpoints WHERE workspace_id=:ws AND connector_id=? AND stream_key=?`, key.connectorId, key.streamKey);
    return row ? { cursor: row.cursor, version: row.version, updatedAt: iso(row.updated_at) } : null;
  }

  advance(actor: string, request: AdvanceCheckpoint): Checkpoint {
    return this.db.command(actor, request.commandId, ['gateway.advanceCheckpoint', request], () => {
      const current = this.checkpoint(request);
      guard(request.expectedVersion === (current?.version ?? '0'), 'STATE_CONFLICT', 'Channel checkpoint has changed', current?.version ?? '0');
      const version = String(BigInt(current?.version ?? '0') + 1n);
      const now = Date.now();
      this.db.run(`INSERT INTO channel_checkpoints VALUES(:ws, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id, connector_id, stream_key)
        DO UPDATE SET cursor=excluded.cursor, version=excluded.version, updated_at=excluded.updated_at`,
      request.connectorId, request.streamKey, request.cursor, version, now);
      return { cursor: request.cursor, version, updatedAt: iso(now) };
    });
  }
}
