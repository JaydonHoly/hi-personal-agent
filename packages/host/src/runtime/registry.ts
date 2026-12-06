import { randomUUID } from 'node:crypto';
import type { Capability, Manifest } from '@personal-agent/protocol';
import { guard, json, must, parse, type Store } from '../storage/store.js';
import type { ExtensionPackage, HostConfig, Installation, WorkerIdentity } from './model.js';
import type { Route } from '../domains/execution/queue.js';

type InstallationRow = {
  id: string; package_digest: string; manifest: string; version: string; state: string;
  desired_enabled: number; generation: string; failures: number; blocked_reason: string | null;
};
type Instance = { id: string; extension_id: string; generation: string; state: string };
export type ExtensionCommand = {
  commandId: string; expectedVersion: string;
  action: 'INSTALL' | 'ENABLE' | 'DISABLE' | 'UPGRADE' | 'RETRY' | 'UNINSTALL'; packageDigest?: string;
};
const installationColumns = `id, package_digest, manifest, CAST(version AS TEXT) AS version, state,
  desired_enabled, CAST(generation AS TEXT) AS generation, failures, blocked_reason`;

export class Registry {
  constructor(private readonly db: Store, private readonly config: Pick<HostConfig, 'providers' | 'channels'>) {}

  list(): Installation[] {
    return this.db.all<InstallationRow>(`SELECT ${installationColumns} FROM extension_installations
      WHERE workspace_id=:ws AND state!='REMOVED' ORDER BY id`).map(row => this.map(row));
  }

  active() {
    return this.db.all<InstallationRow>(`SELECT ${installationColumns} FROM extension_installations
      WHERE workspace_id=:ws AND state='ACTIVE' ORDER BY id`).map(row => this.map(row))
      .filter(item => this.missing(item.manifest).every(dependency => dependency.optional));
  }

  activeCapabilities(): string[] {
    return this.db.all<{ key: string }>(`SELECT capability || '@' || major AS key FROM capability_bindings
      WHERE workspace_id=:ws AND active=1`).map(row => row.key);
  }

  get(id: string): Installation | undefined {
    const row = this.db.get<InstallationRow>(`SELECT ${installationColumns} FROM extension_installations WHERE workspace_id=:ws AND id=?`, id);
    return row && this.map(row);
  }

  private map(row: InstallationRow): Installation {
    return { id: row.id, digest: row.package_digest, manifest: parse(row.manifest), version: row.version,
      state: row.state, desiredEnabled: Boolean(row.desired_enabled), generation: row.generation,
      failures: row.failures, blockedReason: row.blocked_reason ?? undefined };
  }

  command(actor: string, id: string, command: ExtensionCommand, pkg?: ExtensionPackage): Installation {
    return this.db.command(actor, command.commandId, ['extension', id, command], () => {
      const prior = this.get(id);
      const version = prior?.version ?? '0';
      guard(version === command.expectedVersion, 'STATE_CONFLICT', 'Installation version has changed', version);
      const { action } = command;
      if (action === 'INSTALL' || action === 'UPGRADE') {
        guard(pkg && pkg.digest === command.packageDigest && pkg.manifest.id === id,
          'BAD_REQUEST', 'Package identity or digest differs from command');
        guard(action === 'INSTALL' ? !prior || prior.state === 'REMOVED' :
          prior && ['ACTIVE', 'DISABLED', 'BLOCKED'].includes(prior.state),
        'INVALID_TRANSITION', 'Installation cannot replace its package in this state');
        if (action === 'UPGRADE' && prior!.state === 'ACTIVE') {
          this.db.run(`UPDATE extension_installations SET state='DRAINING', version=version+1, failures=0,
            next_package_digest=?, next_manifest=? WHERE workspace_id=:ws AND id=?`, pkg.digest, json(pkg.manifest), id);
          this.withdraw(id, 'DRAINING');
          this.uiChanged(prior!);
        } else {
          this.db.run(`INSERT INTO extension_installations(workspace_id, id, package_digest, manifest, version, state, desired_enabled)
            VALUES(:ws, ?, ?, ?, 1, 'DISABLED', 0) ON CONFLICT(workspace_id,id) DO UPDATE SET
            package_digest=excluded.package_digest, manifest=excluded.manifest, version=version+1,
            state=CASE WHEN desired_enabled=1 THEN 'STARTING' ELSE 'DISABLED' END,
            failures=0, blocked_reason=NULL`, id, pkg.digest, json(pkg.manifest));
        }
      } else {
        const installation = must(prior);
        if (action === 'ENABLE' || action === 'RETRY') {
          guard(installation.state === (action === 'ENABLE' ? 'DISABLED' : 'BLOCKED'), 'INVALID_TRANSITION', 'Extension cannot start in its current state');
          this.db.run(`UPDATE extension_installations SET desired_enabled=1, state='STARTING', failures=0,
            blocked_reason=NULL, version=version+1 WHERE workspace_id=:ws AND id=?`, id);
        } else if (action === 'DISABLE') {
          guard(['STARTING', 'ACTIVE', 'BLOCKED'].includes(installation.state), 'INVALID_TRANSITION', 'Extension cannot be stopped in its current state');
          this.db.run(`UPDATE extension_installations SET desired_enabled=0, state=CASE WHEN state='BLOCKED' THEN 'DISABLED' ELSE 'DRAINING' END,
            version=version+1, blocked_reason=NULL WHERE workspace_id=:ws AND id=?`, id);
          this.withdraw(id, 'DRAINING');
          if (installation.state === 'ACTIVE') this.uiChanged(installation);
        } else {
          guard(installation.state === 'DISABLED', 'INVALID_TRANSITION', 'Disable the extension before removal');
          this.db.run(`UPDATE extension_installations SET state='REMOVED', version=version+1 WHERE workspace_id=:ws AND id=?`, id);
        }
      }
      return must(this.get(id));
    });
  }

  private withdraw(id: string, instanceState: 'DRAINING' | 'LOST' | 'STOPPED'): void {
    this.db.run('UPDATE capability_bindings SET active=0 WHERE workspace_id=:ws AND extension_id=? AND active=1', id);
    this.db.run(`UPDATE extension_instances SET state=? WHERE workspace_id=:ws AND extension_id=?
      AND state IN ('STARTING', 'READY', 'DRAINING')`, instanceState, id);
  }

  private uiChanged(installation: Installation): void {
    if (installation.manifest.contributes?.ui?.length) {
      this.db.change('access.changed', this.db.workspaceId, { kind: 'extension-contributions', extensionId: installation.id });
    }
  }

  bootRecovery(): string[] {
    for (const item of this.list()) if (item.state === 'ACTIVE') this.uiChanged(item);
    const ids = this.db.all<{ id: string }>(`SELECT id FROM extension_instances WHERE workspace_id=:ws
      AND state IN ('STARTING','READY','DRAINING')`).map(row => row.id);
    this.db.run(`UPDATE extension_instances SET state='LOST' WHERE workspace_id=:ws AND state IN ('STARTING','READY','DRAINING')`);
    this.db.run('UPDATE capability_bindings SET active=0 WHERE workspace_id=:ws AND active=1');
    this.db.run(`UPDATE extension_installations SET state=CASE WHEN desired_enabled=1 THEN 'STARTING' ELSE 'DISABLED' END,
      package_digest=COALESCE(next_package_digest, package_digest), manifest=COALESCE(next_manifest, manifest),
      next_package_digest=NULL, next_manifest=NULL, version=version+1 WHERE workspace_id=:ws AND state IN ('ACTIVE','DRAINING')`);
    return ids;
  }

  instances() {
    return this.db.all<{ instanceId: string; extensionId: string; providerVersion: string; generation: string; state: string }>(
      `SELECT id AS instanceId, extension_id AS extensionId, provider_version AS providerVersion,
      CAST(generation AS TEXT) AS generation, state FROM extension_instances WHERE workspace_id=:ws
      ORDER BY rowid DESC LIMIT 100`);
  }

  start(id: string, digest: string): { instanceId: string; generation: string; unavailableOptional: string[] } {
    const installation = must(this.get(id));
    guard(installation.desiredEnabled && ['STARTING', 'BLOCKED'].includes(installation.state), 'INVALID_TRANSITION', 'Extension cannot start');
    guard(installation.digest === digest, 'STATE_CONFLICT', 'Installed package changed before process startup', installation.version);
    guard(!this.db.get(`SELECT 1 FROM extension_instances WHERE workspace_id=:ws AND extension_id=?
      AND state IN ('STARTING','READY','DRAINING')`, id), 'STATE_CONFLICT', 'Previous extension instance is still active');
    const unavailableOptional = this.dependencies(installation.manifest);
    const row = must(this.db.get<{ generation: string }>(`UPDATE extension_installations SET state='STARTING', generation=generation+1,
      blocked_reason=NULL, version=version+1 WHERE workspace_id=:ws AND id=? RETURNING CAST(generation AS TEXT) AS generation`, id));
    const instanceId = randomUUID();
    this.db.run(`INSERT INTO extension_instances VALUES(:ws, ?, ?, ?, ?, 'STARTING')`, instanceId, id, installation.manifest.version, row.generation);
    return { instanceId, generation: row.generation, unavailableOptional };
  }

  ready(id: string, instanceId: string): Route[] {
    const installation = must(this.get(id));
    const instance = this.instance(instanceId);
    guard(instance.extension_id === id && instance.state === 'STARTING' && installation.state === 'STARTING',
      'INVALID_TRANSITION', 'Instance is no longer starting');
    this.dependencies(installation.manifest);
    const routes: Route[] = [];
    for (const provided of this.provides(installation.manifest)) {
      const routeKey = `${provided.capability}@${provided.major}`;
      const selected = this.config.providers?.[routeKey];
      if (selected && selected !== id) continue;
      guard(!this.db.get(`SELECT 1 FROM capability_bindings WHERE workspace_id=:ws AND capability=? AND major=? AND active=1`,
        provided.capability, provided.major), 'STATE_CONFLICT', `Provider already active for ${routeKey}`);
      const { generation } = must(this.db.get<{ generation: string }>(`SELECT CAST(COALESCE(max(generation), 0)+1 AS TEXT) AS generation
        FROM capability_bindings WHERE workspace_id=:ws AND capability=? AND major=?`, provided.capability, provided.major));
      this.db.run('INSERT INTO capability_bindings VALUES(:ws, ?, ?, ?, ?, ?, ?, ?, ?, 1)',
        provided.capability, provided.major, generation, id, installation.manifest.version, installation.digest, provided.schema, instanceId);
      routes.push({ capability: provided.capability, major: provided.major, providerId: id, providerVersion: installation.manifest.version,
        providerDigest: installation.digest, bindingGeneration: generation, schemaId: provided.schema });
    }
    this.db.run("UPDATE extension_instances SET state='READY' WHERE workspace_id=:ws AND id=?", instanceId);
    this.db.run("UPDATE extension_installations SET state='ACTIVE', version=version+1 WHERE workspace_id=:ws AND id=?", id);
    this.uiChanged(installation);
    return routes;
  }

  private provides(manifest: Manifest): Capability[] {
    return manifest.provides.flatMap(provided => provided.capability === 'gateway.delivery'
      ? Object.entries(this.config.channels ?? {}).filter(([, config]) => config.extensionId === manifest.id)
        .map(([connectorId]) => ({ ...provided, capability: `gateway.delivery.${connectorId}` }))
      : [provided]);
  }

  private missing(manifest: Manifest) {
    return manifest.requires.filter(dep => !this.db.get(
      'SELECT 1 FROM capability_bindings WHERE workspace_id=:ws AND capability=? AND major=? AND active=1', dep.capability, dep.major));
  }

  private dependencies(manifest: Manifest): string[] {
    const optional: string[] = [];
    for (const dep of this.missing(manifest)) {
      guard(dep.optional, 'UNAVAILABLE', `Missing required capability ${dep.capability}@${dep.major}`);
      optional.push(dep.capability);
    }
    return optional;
  }

  instance(id: string): Instance {
    return must(this.db.get(`SELECT id, extension_id, CAST(generation AS TEXT) AS generation, state
      FROM extension_instances WHERE workspace_id=:ws AND id=?`, id));
  }

  effective(worker: WorkerIdentity, requireReady: boolean) {
    const instance = this.instance(worker.id);
    guard(instance.generation === worker.generation && (instance.state === 'READY' || !requireReady && instance.state === 'DRAINING'),
      'LEASE_STALE', 'Extension instance is no longer effective');
    const installation = must(this.get(instance.extension_id));
    if (requireReady) this.dependencies(installation.manifest);
    return installation;
  }

  end(id: string, instanceId: string | undefined, reason?: string, countFailure = true, expectedVersion?: string): boolean {
    if (instanceId) {
      const instance = this.instance(instanceId);
      if (instance.extension_id !== id || ['STOPPED', 'LOST'].includes(instance.state)) return false;
    } else if (expectedVersion !== undefined && this.get(id)?.version !== expectedVersion) return false;
    const installation = this.get(id);
    this.withdraw(id, reason ? 'LOST' : 'STOPPED');
    this.db.run(`UPDATE extension_installations SET state=CASE WHEN desired_enabled=0 THEN 'DISABLED'
      WHEN next_package_digest IS NOT NULL THEN 'STARTING' ELSE 'BLOCKED' END,
      blocked_reason=CASE WHEN desired_enabled=1 AND next_package_digest IS NULL THEN ? ELSE NULL END, failures=failures+?,
      package_digest=COALESCE(next_package_digest, package_digest), manifest=COALESCE(next_manifest, manifest),
      next_package_digest=NULL, next_manifest=NULL,
      version=version+1 WHERE workspace_id=:ws AND id=?`, reason ?? null, Number(Boolean(reason && countFailure)), id);
    if (installation?.state === 'ACTIVE') this.uiChanged(installation);
    return true;
  }
}
