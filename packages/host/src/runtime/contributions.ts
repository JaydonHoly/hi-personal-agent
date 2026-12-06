import { maxToolDirectoryBytes, type AssignedConnection, type ConnectionHealth, type ContributionContext,
  type SkillInfo, type UiTarget } from '@personal-agent/protocol';
import { guard, iso, json, parse, type Store } from '../storage/store.js';
import type { Installation } from './model.js';
import type { Registry } from './registry.js';

type McpBinding = { connectorId: string; version: string; capability: string; major: number; instanceId: string | null;
  settings: string; credentialRef: string | null };
type SkillSource = SkillInfo & { file: string; digest?: string };

export class Contributions {
  private readonly health = new Map<string, ConnectionHealth & { instanceId: string; expiresAt: number }>();

  constructor(private readonly db: Store, private readonly registry: Registry) {}

  private mcp(filter: { connectorId?: string; instanceId?: string; after?: string } = {}, limit = -1) {
    return this.db.all<McpBinding>(`SELECT c.id AS connectorId, CAST(c.version AS TEXT) AS version,
      json_extract(c.settings, '$.capability') AS capability, json_extract(c.settings, '$.major') AS major, b.instance_id AS instanceId,
      c.settings, c.credential_ref AS credentialRef
      FROM connectors c LEFT JOIN capability_bindings b ON b.workspace_id=c.workspace_id AND b.active=1
        AND b.capability=json_extract(c.settings, '$.capability') AND b.major=json_extract(c.settings, '$.major')
      WHERE c.workspace_id=:ws AND c.kind='mcp'
        AND json_type(c.settings, '$.capability')='text' AND json_type(c.settings, '$.major')='integer'
        AND (? IS NULL OR c.id=?) AND (? IS NULL OR b.instance_id=?) AND c.id>? ORDER BY c.id LIMIT ?`,
    filter.connectorId ?? null, filter.connectorId ?? null, filter.instanceId ?? null, filter.instanceId ?? null, filter.after ?? '', limit);
  }

  private ready(binding: McpBinding) {
    const status = this.health.get(binding.connectorId);
    if (status && status.expiresAt > Date.now() && status.status === 'READY' &&
      status.version === binding.version && status.instanceId === binding.instanceId) return status;
  }

  report(instanceId: string, report: ConnectionHealth) {
    const [binding] = this.mcp({ connectorId: report.connectorId });
    guard(binding?.instanceId === instanceId, 'FORBIDDEN', 'Connection is outside the active provider binding');
    guard(binding.version === report.version, 'STATE_CONFLICT', 'Connection version has changed', binding.version);
    const actions = report.tools?.map(tool => tool.action) ?? [];
    guard(new Set(actions).size === actions.length, 'BAD_REQUEST', 'Connection tool actions must be unique');
    const now = Date.now();
    const previous = this.health.get(report.connectorId);
    const expiredInstanceId = previous?.status === 'READY' && previous.expiresAt <= now ? previous.instanceId : undefined;
    const expiresAt = now + 5000;
    this.health.set(report.connectorId, { ...report, instanceId, expiresAt });
    return { expiresAt: iso(expiresAt), expiredInstanceId };
  }

  clearHealth(connectorId: string): string | undefined {
    const report = this.health.get(connectorId);
    this.health.delete(connectorId);
    return report?.status === 'READY' ? report.instanceId : undefined;
  }

  expire(now: number) {
    const unavailable = [];
    for (const [id, report] of this.health) {
      if (report.expiresAt > now) continue;
      const instanceId = this.clearHealth(id);
      if (instanceId) unavailable.push({ connectorId: id, instanceId });
    }
    return unavailable;
  }

  boundTo(instanceId: string) {
    return this.mcp({ instanceId }).map(item => ({
      connectorId: item.connectorId, capability: item.capability, major: item.major, healthy: Boolean(this.ready(item)),
    }));
  }

  assigned(instanceId: string, after?: string) {
    const items: AssignedConnection[] = [];
    let bytes = 0;
    for (const { connectorId, capability, major, version, settings, credentialRef } of this.mcp({ instanceId, after }, 33)) {
      const item = { connectorId, capability, major, version, settings: parse<Record<string, unknown>>(settings),
        credentialRef: credentialRef ?? undefined };
      bytes += Buffer.byteLength(json(item)) + 1;
      if (items.length === 32 || bytes > 56 * 1024) return { items, nextAfter: items.at(-1)!.connectorId };
      items.push(item);
    }
    return { items };
  }

  connectionStatus() {
    return this.mcp({}, 100).map(item => ({
      connectorId: item.connectorId, capability: item.capability, major: item.major, version: item.version,
      status: this.ready(item) ? 'READY' as const : 'UNAVAILABLE' as const,
    }));
  }

  tools(active: Installation[], allowed: (connectorId: string) => boolean) {
    const declared = new Set(active.flatMap(item => item.manifest.contributes?.mcpConnections ?? []));
    const directory: Pick<ContributionContext, 'tools' | 'toolsTruncated'> = { tools: [] };
    if (!declared.size) return directory;
    let bytes = 0;
    for (const binding of this.mcp()) {
      const { connectorId, capability, major } = binding;
      const tools = this.ready(binding)?.tools;
      if (!tools?.length || !declared.has(connectorId) || !allowed(connectorId)) continue;
      for (const tool of tools) {
        const item = { ...tool, connectorId, capability, major };
        const size = Buffer.byteLength(json(item)) + 1;
        if (directory.tools.length === 32) return { ...directory, toolsTruncated: true };
        if (bytes + size > maxToolDirectoryBytes) {
          directory.toolsTruncated = true;
          continue;
        }
        directory.tools.push(item);
        bytes += size;
      }
    }
    return directory;
  }

  skills(active: Installation[]): SkillSource[] {
    const builtin = { id: 'extension-creator', version: '1.0.0', extensionId: 'personal-agent.builtin',
      description: 'Create and validate Personal Agent extensions.', file: './skills/extension-creator/SKILL.md' };
    const sources = active.flatMap(({ id: extensionId, digest, manifest }) => (manifest.contributes?.skills ?? []).flatMap(skill =>
      typeof skill === 'string' || !skill.entry || skill.id === builtin.id ? [] :
        [{ id: skill.id, version: skill.version, extensionId, description: manifest.description, file: skill.entry, digest }]));
    const counts = new Map<string, number>();
    for (const skill of sources) {
      const key = `${skill.id}@${skill.version}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [builtin, ...sources.filter(skill => counts.get(`${skill.id}@${skill.version}`) === 1)];
  }

  ui(target: UiTarget, expiresAt: (connectorId: string, extensionId: string) => number | undefined) {
    return this.registry.active().flatMap(({ id, generation, digest, manifest }) =>
      (manifest.contributes?.ui ?? []).flatMap(item => {
        if (item.slot !== target.slot) return [];
        const expiry = expiresAt(item.grantConnectorId, id);
        return expiry === undefined ? [] : [{ extensionId: id, contributionId: item.id, generation,
          digest, expiresAt: iso(expiry), file: manifest.entrypoints!.browser! }];
      }));
  }
}
