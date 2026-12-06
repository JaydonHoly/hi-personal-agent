import { normalizeBaseURL, startAgentAdapter } from '@personal-agent/builtin/agent-adapter';
import { createHostClient, type HostTransport } from '@personal-agent/extension-sdk';
import type { HostCalls, HostMethod } from '@personal-agent/protocol';
import type { AuthorityClient } from '../storage/client.js';
import { agentProvider, type HostConfig, type WorkerIdentity, type WorkspaceConfig } from './model.js';
import type { PrivateConfig } from './private-config.js';

export function agentProviders(config: WorkspaceConfig, uuid: RegExp) {
  const { agent, modelConnectorId, providers } = config;
  if (!agent) return providers;
  if (!modelConnectorId || !uuid.test(modelConnectorId) || !agent.model?.name?.trim() ||
    (agent.system !== undefined && typeof agent.system !== 'string')) throw new Error('Invalid Agent model configuration');
  normalizeBaseURL(agent.model.baseURL);
  const bash = agent.bash;
  if (bash && (!uuid.test(bash.connectorId) || bash.connectorId === modelConnectorId ||
    !Array.isArray(bash.targets) || !bash.targets.length || new Set(bash.targets).size !== bash.targets.length ||
    bash.targets.some(target => typeof target !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(target)))) {
    throw new Error('Invalid Agent Bash targets');
  }
  return { 'agent.resolve@1': agentProvider, 'agent.reply@1': agentProvider, ...providers };
}

export function startAgent(authority: AuthorityClient, privateConfig: PrivateConfig, config: HostConfig) {
  if (!config.agent) return;
  const worker: WorkerIdentity = { kind: 'agent', id: agentProvider, generation: '1' };
  const transport: HostTransport = async <M extends HostMethod>(method: M, request: HostCalls[M]['request'], signal?: AbortSignal) => {
    signal?.throwIfAborted();
    return await authority.call('hostCall', [worker, method, request], method !== 'work.claim') as HostCalls[M]['response'];
  };
  return startAgentAdapter(config.agent, {
    host: createHostClient(transport),
    isReady: () => authority.state === 'READY',
    readContext: lease => authority.call('agentContext', [worker, lease]),
    async readAPIKey(lease, signal) {
      const { connectorId, credentialRef } = await authority.call('agentCredential', [worker, lease], true);
      signal?.throwIfAborted();
      const binding = privateConfig.binding(config.workspaceId, credentialRef);
      if (binding?.extensionId !== agentProvider) throw new Error('Model credential is unavailable to the Agent');
      return privateConfig.read(config.workspaceId, connectorId, credentialRef);
    },
    registerTool: (lease, call) => authority.call('agentTool', [worker, lease, call], true),
    toolStatus: (lease, workId) => authority.call('agentToolStatus', [worker, lease, workId]),
    checkPublic: value => privateConfig.checkPublic(value),
  });
}
