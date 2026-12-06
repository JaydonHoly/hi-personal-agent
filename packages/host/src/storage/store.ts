import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { ProtocolError } from '@personal-agent/protocol';
import { Journal } from './journal.js';
import { Projection } from './projection.js';
import { schema } from './schema.js';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type DbValue = SQLInputValue;
export const json = JSON.stringify;
export const parse = <T>(text: string): T => JSON.parse(text) as T;
export const iso = (unix: number) => new Date(unix).toISOString();
export const digest = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.entries(value).filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a < b ? -1 : Number(a > b))
      .map(([key, item]) => json(key) + ':' + canonical(item)).join(',') + '}';
  }
  return json(value ?? null);
}

export function must<T>(value: T | undefined | null, message = 'Record is unavailable'): T {
  if (value == null) throw new ProtocolError('NOT_FOUND', message);
  return value;
}

export function guard(condition: unknown, code: string, message: string, currentVersion?: string): asserts condition {
  if (!condition) throw new ProtocolError(code, message, currentVersion);
}

export type Change = { seq: string; kind: string; objectId: string; scopeId?: string; version?: string; data: unknown };

export class Store {
  private readonly db: DatabaseSync;
  private readonly journal?: Journal;
  private readonly projection: Projection;
  private poisoned = false;

  constructor(directory: string | null, readonly workspaceId: string, ownerId: string, restoring = false) {
    this.db = new DatabaseSync(':memory:');
    try {
      guard(!directory || restoring || !existsSync(join(directory, 'restore.pending')), 'JOURNAL_CORRUPT', 'Workspace restore has not finished');
      this.db.exec('PRAGMA foreign_keys=ON;');
      this.db.exec(schema);
      this.projection = new Projection(this.db, workspaceId);
      this.journal = directory ? new Journal(directory, workspaceId, restoring) : undefined;
      const state = this.journal?.snapshot();
      let covered = 0n;
      if (state) {
        try {
          this.projection.apply(state.rows, state.anchor.streamEpoch, true);
          covered = BigInt(state.anchor.commitSeq);
        } catch { /* Recovery can rebuild the projection directly from the log. */ }
      }
      this.journal?.replay(commit => {
        if (BigInt(commit.commitSeq) > covered) this.projection.apply(commit.changes, commit.streamEpoch);
      });
      this.projection.watch();
      this.transaction(() => {
        const existing = this.db.prepare('SELECT id, owner_id FROM workspaces LIMIT 1').get();
        guard(!existing || existing.id === workspaceId && existing.owner_id === ownerId,
          'FORBIDDEN', 'Log belongs to a different workspace or owner');
        this.run('INSERT OR IGNORE INTO workspaces(id, owner_id, stream_epoch) VALUES(:ws, ?, ?)', ownerId, randomUUID());
      });
    } catch (error) {
      this.journal?.close();
      this.db.close();
      throw error;
    }
  }

  close(): void {
    if (!this.poisoned && this.journal) {
      try { this.journal.writeSnapshot(this.projection.snapshotRows()); }
      catch { /* The commit log remains sufficient for recovery. */ }
    }
    this.journal?.close();
    this.db.close();
  }

  transaction<T>(handle: () => T): T {
    guard(!this.poisoned, 'UNAVAILABLE', 'Workspace needs log recovery');
    this.db.exec('BEGIN');
    let committed = false;
    try {
      const result = handle();
      const changes = this.projection.mutations();
      const record = changes.length ? this.journal?.stage(this.header().epoch, changes) : undefined;
      this.db.exec('COMMIT');
      committed = true;
      // The projection is private to this writer. The caller sees no result before the log sync.
      if (record) this.journal!.append(record);
      return result;
    } catch (error) {
      if (committed) {
        this.poisoned = true;
        throw new ProtocolError('COMMIT_UNKNOWN', 'Workspace log commit requires recovery');
      }
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  get<T>(sql: string, ...params: DbValue[]): T | undefined {
    return this.db.prepare(sql).get({ ':ws': this.workspaceId }, ...params) as T | undefined;
  }

  all<T>(sql: string, ...params: DbValue[]): T[] {
    return this.db.prepare(sql).all({ ':ws': this.workspaceId }, ...params) as T[];
  }

  run(sql: string, ...params: DbValue[]): void {
    this.db.prepare(sql).run({ ':ws': this.workspaceId }, ...params);
  }

  header(): { epoch: string; seq: string; minSeq: string; paused: number } {
    return must(this.get(`SELECT stream_epoch AS epoch, CAST(seq AS TEXT) AS seq,
      CAST(min_replay_seq AS TEXT) AS minSeq, dispatch_paused AS paused FROM workspaces WHERE id=:ws`));
  }

  verifyEpoch(epoch?: string): void {
    guard(epoch === undefined || epoch === this.header().epoch, 'RECOVERY_REQUIRED', 'Request belongs to a previous workspace epoch');
  }

  change(kind: string, id: string, data: unknown, scopeId?: string, version?: string): string {
    const { seq } = must(this.get<{ seq: string }>('UPDATE workspaces SET seq=seq+1 WHERE id=:ws RETURNING CAST(seq AS TEXT) AS seq'));
    this.run(`INSERT INTO workspace_changes(workspace_id, seq, kind, object_id, scope_id, object_version, payload)
      VALUES(:ws, ?, ?, ?, ?, ?, ?)`, seq, kind, id, scopeId ?? null, version ?? null, json(data));
    return seq;
  }

  changes(after: string, limit: number): Change[] {
    return this.all<Omit<Change, 'data'> & { payload: string }>(`SELECT CAST(seq AS TEXT) AS seq, kind, object_id AS objectId,
      scope_id AS scopeId, object_version AS version, payload FROM workspace_changes
      WHERE workspace_id=:ws AND workspace_changes.seq>? ORDER BY workspace_changes.seq LIMIT ?`, after, limit)
      .map(({ scopeId, version, payload, ...row }) => ({
        ...row, scopeId: scopeId ?? undefined, version: version ?? undefined, data: parse(payload),
      }));
  }

  previous<T>(actor: string, id: string, requestDigest: string): { response: T } | undefined {
    const prior = this.get<{ digest: string; response: string }>(
      'SELECT digest, response FROM commands WHERE workspace_id=:ws AND actor=? AND id=?', actor, id);
    if (!prior) return;
    guard(prior.digest === requestDigest, 'IDEMPOTENCY_CONFLICT', 'Command identity has different content');
    return { response: parse(prior.response) };
  }

  record(actor: string, id: string, requestDigest: string, response: unknown): void {
    this.run('INSERT INTO commands VALUES(:ws, ?, ?, ?, ?)', actor, id, requestDigest, json(response));
  }

  command<T>(actor: string, id: string, request: unknown, apply: () => T, epoch?: string): T {
    const requestDigest = digest(request);
    const prior = this.previous<T>(actor, id, requestDigest);
    if (prior) return prior.response;
    this.verifyEpoch(epoch);
    const result = apply();
    this.record(actor, id, requestDigest, result);
    return result;
  }
}
