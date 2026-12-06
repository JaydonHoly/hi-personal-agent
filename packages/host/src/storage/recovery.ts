import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { syncDirectory, writeAtomic } from './journal.js';
import { json, Store } from './store.js';
import { acquireWriter } from './writer-lock.js';

export function prepareRestoredWorkspace(directory: string, workspaceId: string, ownerId: string): string {
  const release = acquireWriter(directory);
  const marker = join(directory, 'restore.pending');
  let db: Store | undefined;
  try {
    writeAtomic(marker, Buffer.from(workspaceId + '\n'), directory);
    const restored = new Store(directory, workspaceId, ownerId, true);
    db = restored;
    const epoch = randomUUID();
    restored.transaction(() => {
      restored.run('UPDATE workspaces SET stream_epoch=?, min_replay_seq=seq, dispatch_paused=1 WHERE id=:ws', epoch);
    });
    recoverOperations(restored);
    protectUnfrozenWork(restored);
    restored.close();
    db = undefined;
    unlinkSync(marker);
    if (process.platform !== 'win32') syncDirectory(directory);
    return epoch;
  } finally {
    try { db?.close(); } finally { release(); }
  }
}

function recoverOperations(store: Store): void {
  while (true) {
    const batch = store.all<{ id: string; work_id: string; notification_id: string | null; status: string }>(`SELECT id, work_id, notification_id, status
      FROM operations WHERE workspace_id=:ws AND (status IN ('PREPARED','DISPATCHED','WAIT_EXTERNAL','RECONCILE')
        OR status='RESOLVED' AND effect='PARTIAL')
      AND (recovery_uncertain=0 OR status NOT IN ('RECONCILE','RESOLVED')) ORDER BY id LIMIT 16`);
    if (!batch.length) return;
    store.transaction(() => {
      const operations = json(batch.map(item => item.id));
      // The Host starts legacy PARTIAL operations through the normal work-state projection.
      const open = batch.filter(item => item.status !== 'RESOLVED');
      const work = json(open.map(item => item.work_id));
      const notifications = json(open.map(item => item.notification_id).filter(Boolean));
      store.run(`UPDATE operations SET status=CASE WHEN status='RESOLVED' THEN status ELSE 'RECONCILE' END, recovery_uncertain=1
        WHERE workspace_id=:ws AND id IN (SELECT value FROM json_each(?))`, operations);
      store.run(`UPDATE work_items SET state='RECONCILE', wait_reason='RECONCILE', attempt_id=NULL, wake_at=?
        WHERE workspace_id=:ws AND id IN (SELECT value FROM json_each(?))`, Date.now(), work);
      store.run("UPDATE notifications SET status='PENDING' WHERE workspace_id=:ws AND id IN (SELECT value FROM json_each(?))", notifications);
      expire(store, work);
    });
  }
}

function protectUnfrozenWork(store: Store): void {
  while (true) {
    const batch = store.all<{ id: string }>(`SELECT w.id FROM work_items w
      WHERE w.workspace_id=:ws AND w.connector_id IS NOT NULL AND w.state IN ('READY','RUNNING','WAITING','BLOCKED')
      AND (w.state!='WAITING' OR w.wait_reason IS NOT 'RECONCILE')
      AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.workspace_id=w.workspace_id AND o.work_id=w.id)
      ORDER BY w.id LIMIT 16`);
    if (!batch.length) return;
    store.transaction(() => {
      const work = json(batch.map(item => item.id));
      store.run(`UPDATE work_items SET state='WAITING', wait_reason='RECONCILE', attempt_id=NULL
        WHERE workspace_id=:ws AND id IN (SELECT value FROM json_each(?))`, work);
      expire(store, work);
    });
  }
}

function expire(store: Store, work: string): void {
  store.run(`UPDATE attempts SET state='EXPIRED' WHERE workspace_id=:ws AND state='ACTIVE'
    AND work_id IN (SELECT value FROM json_each(?))`, work);
}
