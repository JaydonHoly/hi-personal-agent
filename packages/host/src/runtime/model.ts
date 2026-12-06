import type { HostMethod, Manifest } from '@personal-agent/protocol';
import type { AgentConfig } from '@personal-agent/builtin/agent-adapter';

export type { AgentConfig } from '@personal-agent/builtin/agent-adapter';

export const agentProvider = 'personal-agent.agent';

export const bashCapability = 'agent.tool.bash';
export const bashAction = 'bash.run';

const activeMethods = new Set<HostMethod>([
  'credential.read', 'work.claim', 'work.prepareOperation', 'work.authorizeDispatch', 'gateway.admit', 'gateway.authorizeDispatch',
  'gateway.advanceCheckpoint', 'gateway.checkpoint', 'context.read', 'connection.list', 'connection.report',
]);
export const requiresReadyInstance = (method: HostMethod): boolean => activeMethods.has(method);

export interface ChannelConfig {
  extensionId: string;
  participants: Record<string, string>;
  receiptToken?: string;
}

export interface HostConfig {
  workspaceId: string;
  ownerId: string;
  dataDirectory: string;
  adminToken: string;
  sessionToken: string;
  csrfToken: string;
  origin: string;
  staticDirectory?: string;
  artifactDirectory?: string;
  channels?: Record<string, ChannelConfig>;
  workspaces?: Record<string, WorkspaceConfig>;
  credentials?: Record<string, CredentialConfig>;
  packages?: Record<string, string>;
  providers?: Record<string, string>;
  modelConnectorId?: string;
  modelCredentialRef?: string;
  agent?: AgentConfig;
  limits?: { leaseMs?: number; restartLimit?: number; restartDelayMs?: number; handshakeMs?: number; drainMs?: number };
}

export interface WorkspaceConfig {
  channels?: Record<string, ChannelConfig>;
  providers?: Record<string, string>;
  modelConnectorId?: string;
  modelCredentialRef?: string;
  agent?: AgentConfig;
}

export interface CredentialConfig {
  apiKey: string;
  workspaceId: string;
  connectorId: string;
  extensionId: string;
}

export type BusinessInput = {
  inputId: string;
  viewId: string;
  focus: { scopeId: string | null; focusSeq: string };
  target: { scopeId: string; taskId?: string; expectedVersion?: string } | null;
  refs: readonly { kind: string; id: string; versionId?: string }[];
  text: string;
};

export type ExtensionPackage = { digest: string; manifest: Manifest; directory: string; entry?: string };
export type Installation = {
  id: string;
  digest: string;
  manifest: Manifest;
  version: string;
  state: string;
  desiredEnabled: boolean;
  generation: string;
  failures: number;
  blockedReason?: string;
};

export type WorkerIdentity = { id: string; generation: string; kind: 'instance' | 'device' | 'agent' };

export type DeviceCapability = { capability: string; major: number };

export type BusinessCommand = {
  commandId: string;
  type: string;
  targetId?: string;
  expectedVersion?: string;
  args: Record<string, unknown>;
};
