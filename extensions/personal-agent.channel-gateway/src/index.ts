import { createHash } from 'node:crypto';
import type { ExtensionContext } from '@personal-agent/extension-sdk';
import { createGateway } from '@personal-agent/gateway-sdk';
import type { DeliveryClaim, GatewayPorts, IntakeResult, ReplyRoute, VerifiedInput } from '@personal-agent/gateway-sdk';

type ChannelInput = Omit<VerifiedInput, 'replyRoute'> & Readonly<{ replyRoute: Omit<ReplyRoute, 'connectorId'> }>;

type IncomingItem = Readonly<{ cursor: string; input: ChannelInput }>;
type PageItem = IncomingItem | Readonly<{ cursor: string; disposition: 'recorded' }>;
type Rejection = Extract<IntakeResult, { kind: 'rejected' }>;

interface PollSource {
  read(cursor: string | null, signal: AbortSignal): Promise<readonly PageItem[]>;
  recordRejection(item: IncomingItem, result: Rejection, signal: AbortSignal): Promise<boolean>;
}

// Bind from a channel process's start(context). The driver owns protocol and connection lifecycle.
export function bindChannelGateway(
  context: Pick<ExtensionContext, 'host' | 'signal'>,
  connectorId: string,
  send: GatewayPorts['send'],
) {
  const { gateway: host } = context.host;
  const gateway = createGateway({
    admit: (input, signal) => host.admit(input, signal),
    authorizeDispatch: (claim, signal) => host.authorizeDispatch({ ...claim, connectorId }, signal),
    send(permit, signal) {
      if (permit.target.connectorId !== connectorId) {
        return Promise.resolve({ kind: 'not-sent', code: 'WRONG_CONNECTOR', retryable: false });
      }
      return send(permit, signal);
    },
  });

  function callSignal(signal?: AbortSignal) {
    return signal ? AbortSignal.any([context.signal, signal]) : context.signal;
  }

  function admit(input: ChannelInput, signal: AbortSignal) {
    const { participantRef, sourceMessageKey, replyRoute, text, refs } = input;
    const { conversationRef, threadRef, replyToRef } = replyRoute;
    const inputRefs = refs.map(({ kind, id, versionId }) => versionId === undefined ? { kind, id } : { kind, id, versionId });
    return gateway.receive({ participantRef, sourceMessageKey, text, refs: inputRefs, replyRoute: {
      connectorId, conversationRef,
      ...(threadRef === undefined ? {} : { threadRef }),
      ...(replyToRef === undefined ? {} : { replyToRef }),
    } }, signal);
  }

  return {
    async receive(
      input: ChannelInput,
      acknowledge: (signal: AbortSignal) => Promise<void>,
      cancellation?: AbortSignal,
    ): Promise<IntakeResult> {
      const signal = callSignal(cancellation);
      const result = await admit(input, signal);
      if (isDurable(result) && !signal.aborted) await acknowledge(signal);
      return result;
    },

    async poll(streamKey: string, source: PollSource, cancellation?: AbortSignal): Promise<IntakeResult[]> {
      const signal = callSignal(cancellation);
      if (signal.aborted) return [];
      const key = { connectorId, streamKey };
      let checkpoint = await host.checkpoint(key, signal);
      if (signal.aborted) return [];
      const page = await source.read(checkpoint?.cursor ?? null, signal);
      const lastIndexByCursor = new Map(page.map((item, index) => [item.cursor, index]));
      const results: IntakeResult[] = [];
      let prefixEnd = 0;
      for (const [index, item] of page.entries()) {
        prefixEnd = Math.max(prefixEnd, lastIndexByCursor.get(item.cursor)!);
        if (signal.aborted) break;
        if ('input' in item) {
          const result = await admit(item.input, signal);
          results.push(result);
          if (signal.aborted) break;
          if (!isDurable(result)) {
            if (result.kind !== 'rejected' || !await source.recordRejection(item, result, signal)) break;
          }
        }
        if (signal.aborted) break;
        if (index < prefixEnd) continue;
        const expectedVersion = checkpoint?.version ?? '0';
        const cursor = item.cursor;
        checkpoint = await host.advanceCheckpoint({
          ...key, cursor, expectedVersion, commandId: checkpointCommandId(connectorId, streamKey, expectedVersion, cursor),
        }, signal);
      }
      return results;
    },

    publish: (claim: DeliveryClaim, cancellation?: AbortSignal) => gateway.publish(claim, callSignal(cancellation)),
  };
}

function isDurable(result: IntakeResult) {
  return result.kind === 'committed' || result.kind === 'duplicate';
}

// Derive the same UUID when a replacement instance retries an unconfirmed checkpoint write.
function checkpointCommandId(connectorId: string, streamKey: string, version: string, cursor: string) {
  const hash = createHash('sha256').update(JSON.stringify(['channel-checkpoint', connectorId, streamKey, version, cursor]));
  const bytes = hash.digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
