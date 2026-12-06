import assert from 'node:assert/strict';
import { createHostClient, defineExtension, ProtocolError, type HostCalls, type HostMethod,
  type HostTransport, type VerifiedInput } from '@personal-agent/extension-sdk';
import { validateManifest } from '@personal-agent/protocol';

const input: VerifiedInput = {
  participantRef: 'local', sourceMessageKey: 'original-message', text: 'Local consumer', refs: [],
  replyRoute: { connectorId: 'connector', conversationRef: 'thread' },
};
const controller = new AbortController();
let calls = 0;
const transport: HostTransport = async <M extends HostMethod>(method: M, request: HostCalls[M]['request'], signal?: AbortSignal) => {
  if (method === 'connection.list') {
    assert.deepEqual(request, {});
    return { items: [] } as HostCalls[M]['response'];
  }
  assert.equal(method, 'gateway.admit');
  assert.equal(request, input);
  assert.equal(signal, controller.signal);
  if (++calls === 2) throw new ProtocolError('RATE_LIMITED', 'Local fixture capacity', undefined, 125);
  return { kind: 'committed', inputId: 'committed-input', receivedSeq: '1' } as HostCalls[M]['response'];
};
const extension = defineExtension({
  provides: [],
  async start({ host, signal }) {
    assert.equal(validateManifest({}), false);
    assert.deepEqual(await host.connections.list(), { items: [] });
    assert.deepEqual(await host.gateway.admit(input, signal), { kind: 'committed', inputId: 'committed-input', receivedSeq: '1' });
    assert.deepEqual(await host.gateway.admit(input, signal), { kind: 'unavailable', retryAfterMs: 125 });
  },
});
await extension.start({ host: createHostClient(transport), signal: controller.signal, unavailableOptional: [] });
