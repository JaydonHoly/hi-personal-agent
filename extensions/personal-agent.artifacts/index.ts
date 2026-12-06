import { randomUUID } from 'node:crypto';
import { guard, iso, must, type Store } from '../../apps/host/src/storage/store.js';

export type ArtifactActor = { id: string; owner: boolean };
export type UploadRequest = { commandId: string; size: number; sha256: string; mime: string };
type Upload = { id: string; actor_id: string; size: number; sha256: string; mime: string;
  expires_at: number; received: number; version_id: string | null };
type Version = { id: string; artifactId: string; size: number; sha256: string; mime: string; title: string; createdAt: number; actorId: string };

export class Artifacts {
  constructor(private readonly db: Store) {}

  create(actor: ArtifactActor, request: UploadRequest, epoch?: string) {
    return this.db.command(actor.id, request.commandId, ['uploads.create', request], () => {
      const id = randomUUID();
      const expiresAt = Date.now() + 900_000;
      this.db.run(`INSERT INTO uploads(workspace_id, id, actor_id, size, sha256, mime, expires_at) VALUES(:ws, ?, ?, ?, ?, ?, ?)`,
        id, actor.id, request.size, request.sha256, request.mime, expiresAt);
      return { uploadId: id, expiresAt: iso(expiresAt) };
    }, epoch);
  }

  upload(actor: ArtifactActor, id: string): Upload {
    const row = must(this.db.get<Upload>('SELECT * FROM uploads WHERE workspace_id=:ws AND id=? AND actor_id=?', id, actor.id));
    guard(row.expires_at > Date.now() || row.version_id, 'INVALID_TRANSITION', 'Upload has expired');
    return row;
  }

  received(actor: ArtifactActor, id: string): void {
    this.upload(actor, id);
    this.db.run('UPDATE uploads SET received=1 WHERE workspace_id=:ws AND id=?', id);
  }

  publish(actor: ArtifactActor, uploadId: string, request: { commandId: string; artifactId?: string; title: string }, epoch?: string) {
    return this.db.command(actor.id, request.commandId, ['uploads.publish', uploadId, request], () => {
      const upload = this.upload(actor, uploadId);
      guard(upload.received, 'INVALID_TRANSITION', 'Verified upload content is unavailable');
      if (upload.version_id) {
        const version = this.version(actor, upload.version_id);
        guard((!request.artifactId || version.artifactId === request.artifactId) && version.title === request.title,
          'IDEMPOTENCY_CONFLICT', 'Upload was already published with different metadata');
        return { artifactId: version.artifactId, versionId: version.id, sha256: version.sha256, size: version.size };
      }
      const artifactId = request.artifactId ?? randomUUID();
      if (request.artifactId) must(this.db.get('SELECT id FROM artifacts WHERE workspace_id=:ws AND id=? AND actor_id=?', artifactId, actor.id));
      else this.db.run('INSERT INTO artifacts VALUES(:ws, ?, ?, ?)', artifactId, actor.id, request.title);
      const versionId = randomUUID();
      this.db.run('INSERT INTO artifact_versions VALUES(:ws, ?, ?, ?, ?, ?, ?)', versionId, artifactId, upload.sha256, upload.size, upload.mime, Date.now());
      this.db.run('UPDATE uploads SET version_id=? WHERE workspace_id=:ws AND id=?', versionId, uploadId);
      this.db.change('artifact.changed', artifactId, { versionId }, undefined, undefined);
      return { artifactId, versionId, sha256: upload.sha256, size: upload.size };
    }, epoch);
  }

  version(actor: ArtifactActor, id: string): Version {
    return must(this.db.get<Version>(`SELECT v.id, v.artifact_id AS artifactId, v.size, v.sha256, v.mime, v.created_at AS createdAt,
      a.title, a.actor_id AS actorId FROM artifact_versions v JOIN artifacts a ON a.workspace_id=v.workspace_id AND a.id=v.artifact_id
      WHERE v.workspace_id=:ws AND v.id=? AND (?=1 OR a.actor_id=?)`, id, Number(actor.owner), actor.id));
  }
}
