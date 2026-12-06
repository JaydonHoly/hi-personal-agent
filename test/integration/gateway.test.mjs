import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGateway } from '../../packages/gateway-sdk/dist/index.js';

const claim = { operationId: 'original', attemptId: 'attempt', leaseToken: 'lease', commandId: 'command' };
const permit = {
  operationId: claim.operationId,
  dispatchGeneration: '7',
  target: { connectorId: 'channel', conversationRef: 'room' },
  payload: { text: 'reply', artifactVersionIds: ['artifact-version'] },
};

test('cancellation after authorization produces evidence for the same permit without calling send', async () => {
  const controller = new AbortController();
  const gateway = createGateway({
    admit: () => assert.fail('pre-cancelled intake called its port'),
    async authorizeDispatch(actualClaim, signal) {
      assert.equal(actualClaim, claim);
      assert.equal(signal, controller.signal);
      controller.abort();
      return { kind: 'permitted', permit };
    },
    send: () => assert.fail('cancelled dispatch called the channel'),
  });

  assert.deepEqual(await gateway.publish(claim, controller.signal), {
    kind: 'evidence', operationId: permit.operationId, dispatchGeneration: permit.dispatchGeneration,
    evidence: { kind: 'not-sent', code: 'ABORTED', retryable: true },
  });
  assert.deepEqual(await gateway.publish(claim, controller.signal), { kind: 'not-permitted', reason: 'ABORTED' });
});

test('late cancellation preserves evidence already obtained by the channel', async () => {
  const controller = new AbortController();
  const evidence = { kind: 'accepted', evidenceRef: 'platform-receipt' };
  const gateway = createGateway({
    admit: () => assert.fail('publish called the intake port'),
    authorizeDispatch: async () => ({ kind: 'permitted', permit }),
    async send(actualPermit, signal) {
      assert.equal(actualPermit, permit);
      assert.equal(signal, controller.signal);
      controller.abort();
      return evidence;
    },
  });
  assert.deepEqual(await gateway.publish(claim, controller.signal), {
    kind: 'evidence', operationId: permit.operationId, dispatchGeneration: permit.dispatchGeneration, evidence,
  });
});

test('an inconsistent permit cannot send a different operation', async () => {
  const gateway = createGateway({
    admit: () => assert.fail('publish called the intake port'),
    authorizeDispatch: async () => ({ kind: 'permitted', permit: { ...permit, operationId: 'other' } }),
    send: () => assert.fail('inconsistent permit called the channel'),
  });
  await assert.rejects(gateway.publish(claim, new AbortController().signal), /does not match/);
});
