import { bindChannelGateway } from '../../../extensions/personal-agent.channel-gateway/dist/index.js';
import { defineExtension } from '../../../packages/extension-sdk/dist/index.js';
import { connect } from '../gateway-ipc.mjs';
import { publicFeedInput, readPublicFeed } from '../gateway-public-feeds.mjs';

const [connectorId, sourceProof] = process.argv.slice(2);
const streamKey = 'inbox';
const lifetime = new AbortController();
const ready = Promise.withResolvers();
process.once('disconnect', () => lifetime.abort());

const request = connect(process, {
  async receive(message) {
    const input = normalize(message);
    if (!input) return { kind: 'rejected', code: 'UNAUTHENTICATED' };
    const { channel } = await ready.promise;
    return channel.receive(input, (signal) => request('ack', [message.id], signal));
  },

  async poll() {
    const { channel } = await ready.promise;
    return channel.poll(streamKey, source);
  },

  async feed(source) {
    if (source !== connectorId) throw Error('External feed does not belong to this connection');
    const { channel } = await ready.promise;
    const sample = await readPublicFeed(source, lifetime.signal);
    return { ...sample, result: await channel.receive(publicFeedInput(sample), async () => {}) };
  },

  async publish(claim) {
    const { channel, host } = await ready.promise;
    const result = await channel.publish(claim);
    if (result.kind === 'evidence') {
      const { operationId, dispatchGeneration, evidence } = result;
      await host.gateway.reportDelivery({
        commandId: crypto.randomUUID(), operationId, dispatchGeneration, evidence,
        receiptKey: JSON.stringify([operationId, dispatchGeneration, evidence]),
      }, AbortSignal.timeout(2_000));
    }
    return result;
  },

  async report(receipt) {
    const { host } = await ready.promise;
    return host.gateway.reportDelivery(receipt, fixtureSignal);
  },

  stop: () => lifetime.abort(),
});

const source = {
  async read(cursor, signal) {
    const page = await request('read', [cursor], signal);
    const verified = [];
    for (const { cursor, message } of page) {
      const input = normalize(message);
      if (!input) break;
      if (message.unsupported) {
        await request('recordDisposition', [input.sourceMessageKey, 'UNSUPPORTED'], signal);
        verified.push({ cursor, disposition: 'recorded' });
      } else {
        verified.push({ cursor, input });
      }
    }
    return verified;
  },
  async recordRejection({ input }, rejection, signal) {
    if (rejection.code !== 'FORBIDDEN') return false;
    await request('recordDisposition', [input.sourceMessageKey, rejection.code], signal);
    return true;
  },
};

const hostMethods = {
  'gateway.admit': 'admit',
  'gateway.authorizeDispatch': 'authorize',
  'gateway.checkpoint': 'checkpoint',
  'gateway.advanceCheckpoint': 'advance',
  'gateway.reportDelivery': 'report',
};

export const fixtureSignal = lifetime.signal;
export const fixtureTransport = (method, value, signal) => request(hostMethods[method], [value], signal);

export default defineExtension({
  provides: [{ capability: 'gateway.delivery', major: 1, schema: 'gateway.delivery@1' }],
  start(context) {
    ready.resolve({ channel: bindChannelGateway(context, connectorId, send), host: context.host });
  },
});

function normalize(message) {
  if (message.proof !== sourceProof) return null;
  return {
    participantRef: message.author,
    sourceMessageKey: JSON.stringify([message.room, message.id]),
    replyRoute: {
      conversationRef: message.room,
      ...(message.topic === undefined ? {} : { threadRef: message.topic }),
      replyToRef: message.id,
    },
    text: message.body,
    refs: message.refs ?? [],
    ...message.untrustedRouting,
  };
}

async function send(permit, signal) {
  try {
    return await request('send', [permit], signal);
  } catch (error) {
    if (signal.aborted && error === signal.reason) return { kind: 'unknown', reason: 'CANCELLED_IN_FLIGHT' };
    if (error.code === 'ECONNRESET') return { kind: 'unknown', reason: 'CHANNEL_RESPONSE_LOST' };
    throw error;
  }
}
