import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { bashTool, runTurn, type ToolCall, type ToolResult, type TurnResult } from '@personal-agent/agent-sdk/agent';
import { openaiCompatible, type ModelAdapter } from '@personal-agent/agent-sdk/model';
import type { TurnContext } from '@personal-agent/agent-sdk/session';
import type { HostClient, LeaseRef, WorkSpec } from '@personal-agent/extension-sdk';

export { normalizeBaseURL } from '@personal-agent/agent-sdk/model';
export type { ToolCall } from '@personal-agent/agent-sdk/agent';

export type AgentConfig = {
  model: { baseURL: string; name: string };
  system?: string;
  bash?: { connectorId: string; targets: readonly string[] };
};

type AgentAdapterPorts = {
  host: HostClient;
  isReady(): boolean;
  readContext(lease: LeaseRef): Promise<Omit<TurnContext, 'system'>>;
  readAPIKey(lease: LeaseRef, signal?: AbortSignal): Promise<string>;
  registerTool(lease: LeaseRef, call: ToolCall): Promise<ToolResult>;
  toolStatus(lease: LeaseRef, workId: string): Promise<ToolResult>;
  checkPublic(value: unknown): void;
};

export function startAgentAdapter(agent: AgentConfig, ports: AgentAdapterPorts) {
  const stop = new AbortController();
  const { host } = ports;
  const running = serve();
  return async () => {
    stop.abort();
    await running;
  };

  async function serve() {
    while (!stop.signal.aborted) {
      try {
        const claim = ports.isReady() && await host.work.claim(randomUUID(), stop.signal);
        if (claim) {
          const lease = () => ({ attemptId: claim.attemptId, leaseToken: claim.leaseToken, commandId: randomUUID() });
          if (claim.work.kind === 'RESOLVE_INPUT') {
            await host.work.report({ ...lease(), outcome: 'SUCCEEDED', result: { kind: 'chat' } }, stop.signal);
          } else if (claim.work.kind === 'REPLY') {
            await reply(claim.work, claim.expiresAt, lease);
          }
          continue;
        }
      } catch {
        // The authority expires an unclosed claim and retains its committed state.
      }
      await delay(200, undefined, { signal: stop.signal }).catch(() => {});
    }
  }

  async function reply(work: Extract<WorkSpec, { kind: 'REPLY' }>, expiresAt: string, lease: () => LeaseRef) {
    const current = new AbortController();
    const signal = AbortSignal.any([stop.signal, current.signal]);
    const timeout = AbortSignal.timeout(120_000);
    const modelSignal = AbortSignal.any([signal, timeout]);
    const renewal = renew(host, expiresAt, lease, signal).catch(() => current.abort());
    const { turnId, lastChunkSeq } = work;
    let sequence = BigInt(lastChunkSeq);
    let text = '';
    let committed = 0;
    let lastFlush = 0;
    const flush = async () => {
      while (committed < text.length) {
        let end = Math.min(text.length, committed + 8192);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
        const part = text.slice(committed, end);
        const { chunkSeq } = await host.turn.chunk({ ...lease(), chunkSeq: String(sequence + 1n), text: part }, signal);
        sequence = BigInt(chunkSeq);
        committed = end;
      }
      lastFlush = Date.now();
    };
    let modelReplaced = false;
    const adapter: ModelAdapter = async (request, options) => {
      const apiKey = await ports.readAPIKey(lease(), request.signal).catch(error => {
        modelReplaced = error?.code === 'MODEL_CONFIGURATION_CHANGED';
        throw error;
      });
      request.signal?.throwIfAborted();
      return openaiCompatible({ ...agent.model, apiKey })(request, options);
    };
    const tools = agent.bash ? [bashTool(agent.bash.targets)] : [];
    try {
      let result: TurnResult;
      try {
        result = await runTurn({
          adapter, tools,
          async readContext() {
            const context = await ports.readContext(lease());
            return { ...context, system: agent.system ?? 'You are Personal Agent.' };
          },
          async onEvent(event) {
            if (event.kind !== 'delta') return;
            const next = text + event.text;
            if (!replyFits(next)) throw new Error('Reply exceeds the host text budget');
            ports.checkPublic(next);
            text = next;
            if (Date.now() - lastFlush >= 200 || text.length - committed >= 4096) await flush();
          },
          async invokeTool(call, toolSignal) {
            await flush();
            ports.checkPublic(call.args);
            return await invokeTool(lease, call, toolSignal);
          },
        }, { turnId, signal: modelSignal, maxModelRequests: 8, maxToolCalls: 8, maxOutputTokens: 4096 });
      } catch {
        result = { status: 'failed', code: 'HOST_FAILED' };
      }
      if (signal.aborted) return;
      if (result.status === 'waiting') {
        const wait = result.waitingOn;
        const message = wait.kind === 'unknown' ? `外部操作待核对（${wait.operationRef}）。` :
          `工具工作待处理（${wait.workRef}，${wait.reason}）。`;
        const reply = text + (text ? '\n\n' : '') + message;
        if (replyFits(reply)) text = reply;
      }
      await flush();
      if (text && (result.status === 'done' || result.status === 'waiting')) {
        await host.work.report({ ...lease(), outcome: 'SUCCEEDED', result: { text, artifactVersionIds: [] } }, signal);
      } else {
        await host.work.report({ ...lease(), outcome: 'FAILED',
          result: { code: modelReplaced ? 'MODEL_CONFIGURATION_CHANGED' : timeout.aborted ? 'MODEL_TIMEOUT' : result.status === 'failed' ? result.code :
            result.status === 'done' ? 'EMPTY_REPLY' : 'HOST_FAILED' } }, signal);
      }
    } finally {
      current.abort();
      await renewal;
    }
  }

  async function invokeTool(lease: () => LeaseRef, call: ToolCall, signal: AbortSignal): Promise<ToolResult> {
    signal.throwIfAborted();
    let result = await ports.registerTool(lease(), call);
    if (result.kind !== 'pending' || result.reason !== 'QUEUED') return result;
    const { workRef } = result;
    const until = Date.now() + 1000;
    do {
      await delay(100, undefined, { signal });
      result = await ports.toolStatus(lease(), workRef);
    } while (Date.now() < until && result.kind === 'pending' && ['PREPARED', 'DISPATCHED'].includes(result.reason));
    return result;
  }
}

function replyFits(text: string): boolean {
  return text.length <= 32_768 && Buffer.byteLength(JSON.stringify({ text, artifactVersionIds: [] })) <= 48 * 1024;
}

async function renew(host: HostClient, expiresAt: string, lease: () => LeaseRef, signal: AbortSignal) {
  while (!signal.aborted) {
    await delay(Math.max(1, (Date.parse(expiresAt) - Date.now()) / 2), undefined, { signal });
    ({ expiresAt } = await host.work.renew(lease(), signal));
  }
}
