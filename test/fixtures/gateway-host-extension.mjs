import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { bindChannelGateway } from './gateway-binding.mjs';
import { publicFeedInput, readPublicFeed } from './gateway-public-feeds.mjs';

const config = JSON.parse(await readFile(new URL('fixture-config.json', import.meta.url), 'utf8'));
const controlUrl = `${config.url}/${config.name}`;

async function platform(action, input, signal) {
  const response = await fetch(`${config.url}/platform/${config.name}/${action}`, {
    method: 'POST', body: JSON.stringify(input), signal,
  });
  if (!response.ok) throw Error(`Platform fixture returned ${response.status}`);
  return response.json();
}

function normalizeWebhook({ body, signature }, webhookSecret) {
  if (typeof signature !== 'string' || !/^sha256=[0-9a-f]{64}$/.test(signature)) return null;
  const expected = createHmac('sha256', webhookSecret).update(body).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))) return null;
  const { id, thread, text, participant = 'owner', refs = [] } = JSON.parse(body.toString());
  return {
    participantRef: participant,
    sourceMessageKey: id,
    replyRoute: { conversationRef: 'fixture-webhook', threadRef: thread, replyToRef: id },
    text,
    refs,
  };
}

function loseHostResponse(port, input, signal) {
  const wait = new AbortController();
  const result = port(input, AbortSignal.any([signal, wait.signal]));
  wait.abort();
  return result;
}

async function send(permit, signal) {
  let response;
  try {
    response = await platform('send', permit, signal);
  } catch (error) {
    if (signal.aborted || ['ECONNRESET', 'UND_ERR_SOCKET'].includes(error.cause?.code)) {
      return { kind: 'unknown', reason: 'PLATFORM_RESPONSE_LOST' };
    }
    throw error;
  }
  if (response.exitAfterSend) process.exit(17);
  return response.evidence;
}

function report(host, result, reconciliation) {
  const { operationId, dispatchGeneration, evidence } = result;
  return host.gateway.reportDelivery({
    commandId: randomUUID(), operationId, dispatchGeneration, evidence,
    receiptKey: `${dispatchGeneration}:${evidence.kind}:${operationId}`, reconciliation,
  }, AbortSignal.timeout(5000));
}

function gatewayActions(context, webhookSecret) {
  const { host, signal } = context;
  const bind = (overrides, connectorId = config.connectorId) => bindChannelGateway({ ...context, host: { ...host,
    gateway: { ...host.gateway, ...overrides },
  } }, connectorId, send);
  const gateway = bind();
  const lostPermitGateway = bind({
    authorizeDispatch: (claim, signal) => loseHostResponse(host.gateway.authorizeDispatch, claim, signal),
  });
  const lostAdmissionGateway = bind({
    admit: (input, signal) => loseHostResponse(host.gateway.admit, input, signal),
  });
  function admitFeed(sample) {
    if (sample.source !== config.feedSource) throw Error('External feed does not belong to this connection');
    return gateway.receive(publicFeedInput(sample), async () => {});
  }

  return {
    webhook(raw) {
      const input = normalizeWebhook(raw, webhookSecret);
      if (!input) return { kind: 'rejected', code: 'UNAUTHENTICATED' };
      return (raw.dropAdmission ? lostAdmissionGateway : gateway).receive(input,
        signal => platform('ack', { id: input.sourceMessageKey }, signal));
    },
    poll({ streamKey, stopBeforeCursor, unavailableInput }) {
      const polling = stopBeforeCursor === undefined && unavailableInput === undefined ? gateway : bind({
        admit(input, signal) {
          if (input.sourceMessageKey === unavailableInput) return Promise.resolve({ kind: 'unavailable' });
          return host.gateway.admit(input, signal);
        },
        advanceCheckpoint(update, signal) {
          if (update.cursor === stopBeforeCursor) throw Error('Checkpoint interrupted before commit');
          return host.gateway.advanceCheckpoint(update, signal);
        },
      });
      return polling.poll(streamKey, {
        async read(cursor, signal) {
          const page = await platform('read', { streamKey, cursor }, signal);
          const verified = [];
          for (const [index, item] of page.entries()) {
            const input = normalizeWebhook(item, webhookSecret);
            if (!input) {
              const incomplete = new Set(page.slice(index).map(entry => entry.cursor));
              const boundary = verified.findIndex(entry => incomplete.has(entry.cursor));
              return boundary < 0 ? verified : verified.slice(0, boundary);
            }
            verified.push({ cursor: item.cursor, input });
          }
          return verified;
        },
        async recordRejection({ input }, result, signal) {
          if (result.code !== 'FORBIDDEN') return false;
          await platform('dispose', { id: input.sourceMessageKey, code: result.code }, signal);
          return true;
        },
      });
    },
    async feed(source) {
      if (source !== config.feedSource) throw Error('External feed does not belong to this connection');
      const sample = await readPublicFeed(source, signal);
      return { ...sample, result: await admitFeed(sample) };
    },
    feedReplay: admitFeed,
    async publish({ claim, dropPermit, wrongConnector }) {
      const binding = wrongConnector ? bind({}, wrongConnector) : dropPermit ? lostPermitGateway : gateway;
      const result = await binding.publish(claim);
      if (result.kind === 'evidence') await report(host, result);
      return result;
    },
    async reconcile({ operationId, dispatchGeneration, attemptId, leaseToken }) {
      const evidence = await platform('lookup', { operationId, dispatchGeneration }, signal);
      return report(host, { operationId, dispatchGeneration, evidence }, { attemptId, leaseToken });
    },
  };
}

async function listenForWebhook(actions, signal) {
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/webhook') return res.writeHead(404).end();
    const chunks = [];
    let length = 0;
    try {
      for await (const part of req) {
        length += part.length;
        if (length > 24 * 1024) return res.writeHead(413).end();
        chunks.push(part);
      }
      const result = await actions.webhook({
        body: Buffer.concat(chunks), signature: req.headers['x-hub-signature-256'],
        dropAdmission: req.headers['x-fixture-drop-admission-response'] === '1',
      });
      const status = result.kind === 'committed' || result.kind === 'duplicate' ? 202
        : result.code === 'UNAUTHENTICATED' ? 401
        : result.code === 'FORBIDDEN' ? 403
        : result.code === 'IDEMPOTENCY_CONFLICT' ? 409 : 503;
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
    } catch {
      res.writeHead(503).end();
    }
  });
  const opened = once(server, 'listening', { signal });
  const close = () => {
    server.close();
    server.closeAllConnections();
  };
  try {
    server.listen(0, '127.0.0.1');
    await opened;
    await platform('ready', { port: server.address().port }, signal);
    return close;
  } catch (error) {
    close();
    throw error;
  }
}

export default {
  provides: config.capabilities,
  async start(context) {
    const { host, signal } = context;
    const { apiKey } = await host.credentials.read({ connectorId: config.connectorId, credentialRef: config.credentialRef }, signal);
    const actions = gatewayActions(context, apiKey);
    const close = await listenForWebhook(actions, signal);
    try {
      while (!signal.aborted) {
        const next = await fetch(controlUrl, { signal });
        if (next.status === 204) {
          await delay(35, undefined, { signal });
          continue;
        }
        const { id, port, method, input } = await next.json();
        let response;
        try {
          const result = await (port === 'channel' ? actions[method](input) : host[port][method](input, signal));
          response = { id, result };
        } catch (error) {
          response = { id, error: error.code ?? error.message };
        }
        await fetch(controlUrl, { method: 'POST', body: JSON.stringify(response), signal });
      }
    } finally {
      close();
    }
  },
};
