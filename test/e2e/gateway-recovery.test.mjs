import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { eventually, fixture, lease, route } from '../fixtures/host.mjs';

test('channel ingress, original thread delivery, unknown sends and process isolation use the live host', {
  skip: process.platform !== 'win32', timeout: 55_000,
}, async t => {
  const f = await fixture(t);
  const [agent, first, second] = await Promise.all(['fixture.agent', 'fixture.channel-a', 'fixture.channel-b'].map(f.activate));
  for (const extension of [agent, first, second]) assert.equal(extension.state, 'ACTIVE');

  const action = (name, port, method, input) => f.action(`fixture.${name}`, port, method, input);
  const claim = (name, kind) => eventually(() => action(name, 'work', 'claim', randomUUID()),
    value => value?.work?.kind === kind, `Claim ${kind}`);
  const sendInput = (name, connector, thread) => {
    const input = { participantRef: 'owner', sourceMessageKey: 'message-' + thread,
      replyRoute: route(connector, thread), text: `Question from ${thread}`, refs: [] };
    return { input, admit: () => action(name, 'gateway', 'admit', input) };
  };
  const firstInput = sendInput('channel-a', f.connectorA, 'thread-1');
  const secondInput = sendInput('channel-a', f.connectorA, 'thread-2');
  const committed = await firstInput.admit();
  assert.equal(committed?.kind, 'committed', JSON.stringify(committed));
  const replacement = await firstInput.admit();
  assert.deepEqual(replacement, { ...committed, kind: 'duplicate' });
  const conflict = await action('channel-a', 'gateway', 'admit', { ...firstInput.input, text: 'different' });
  assert.deepEqual(conflict, { kind: 'rejected', code: 'IDEMPOTENCY_CONFLICT' });
  const foreign = await action('channel-b', 'gateway', 'admit', firstInput.input);
  assert.deepEqual(foreign, { kind: 'rejected', code: 'FORBIDDEN' });
  assert.equal((await secondInput.admit()).kind, 'committed');

  const key = { connectorId: f.connectorA, streamKey: 'poll' };
  assert.equal(await action('channel-a', 'gateway', 'checkpoint', key), null);
  assert.equal((await action('channel-a', 'gateway', 'advanceCheckpoint', {
    ...key, commandId: randomUUID(), expectedVersion: '0', cursor: 'two',
  })).version, '1');

  const grant = await f.command('grant.put', { connectorId: f.connectorA, resourceScope: '*', actions: ['channel.send'],
    limits: { maxDispatches: 4 }, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  assert.equal(grant.status, 200, JSON.stringify(grant.data));
  const initialTurnIds = new Set();
  for (let index = 0; index < 2; index++) {
    const work = await claim('agent', 'RESOLVE_INPUT');
    assert.deepEqual(await action('agent', 'work', 'report', { ...lease(work), outcome: 'SUCCEEDED', result: { kind: 'chat' } }),
      { status: 'SUCCEEDED' });
    const reply = await claim('agent', 'REPLY');
    initialTurnIds.add(reply.work.turnId);
    if (!index) {
      assert.deepEqual(await action('agent', 'work', 'report', { ...lease(reply), outcome: 'SUCCEEDED',
        result: { text: '界'.repeat(18_000), artifactVersionIds: [] } }), { error: 'BAD_REQUEST' });
    }
    await f.api('/views/' + randomUUID(), { method: 'PUT', payload: { focusScopeId: reply.work.scopeId, focusSeq: '1' } });
    assert.deepEqual(await action('agent', 'turn', 'chunk', { ...lease(reply), chunkSeq: '1', text: 'part' }), { chunkSeq: '1' });
    assert.deepEqual(await action('agent', 'work', 'report', { ...lease(reply), outcome: 'SUCCEEDED',
      result: { text: 'Reply to ' + reply.work.text, artifactVersionIds: [] } }), { status: 'SUCCEEDED' });
  }

  const delivery = await claim('channel-a', 'DELIVERY');
  const operationId = delivery.existingOperation.operationId;
  const request = { ...lease(delivery), operationId };
  const setDispatch = mode => f.runtime('/dispatch-control', { method: 'POST', payload: { commandId: randomUUID(), mode } });
  assert.equal((await setDispatch('PAUSE')).data.mode, 'PAUSE');
  assert.deepEqual(await action('channel-a', 'gateway', 'authorizeDispatch', { ...request, commandId: randomUUID() }),
    { kind: 'not-permitted', reason: 'DISPATCH_PAUSED' });
  assert.equal((await setDispatch('RESUME')).data.mode, 'RESUME');
  const permit = await action('channel-a', 'gateway', 'authorizeDispatch', request);
  assert.equal(permit.kind, 'permitted', JSON.stringify(permit));
  assert.equal(permit.permit.target.conversationRef, 'workspace-chat');
  assert.match(permit.permit.payload.text, new RegExp(permit.permit.target.threadRef));
  assert.equal((await action('channel-a', 'gateway', 'authorizeDispatch', request)).kind, 'not-permitted');
  f.action('fixture.channel-a', '', 'exit', null, true);
  await f.ready('fixture.channel-a', 'ACTIVE', row => row.generation !== first.generation);
  const recovered = await claim('channel-a', 'DELIVERY');
  // The other thread can be sent while the first operation waits to be reconciled.
  const target = recovered.purpose === 'RECONCILE' ? await claim('channel-a', 'DELIVERY') : recovered;
  const secondPermit = await action('channel-a', 'gateway', 'authorizeDispatch', { ...lease(target), operationId: target.existingOperation.operationId });
  assert.equal(secondPermit.kind, 'permitted', JSON.stringify(secondPermit));
  assert.notEqual(secondPermit.permit.target.threadRef, permit.permit.target.threadRef);
  const signed = payload => f.api(`/connectors/${f.connectorA}/ingress`, {
    method: 'POST', payload,
    headers: { 'x-personal-agent-signature': 'sha256=' + createHmac('sha256', f.receiptToken).update(f.connectorA + '\n')
      .update(JSON.stringify(payload)).digest('hex') },
  });
  const earlier = { kind: 'receipt', externalRef: 'second-send', receiptKey: 'second-push', evidenceRef: 'platform/push',
    outcome: 'SUCCEEDED', effect: 'APPLIED' };
  assert.equal((await signed(earlier)).data.status, 'RECONCILE');
  await Promise.all(Array.from({ length: 17 }, (_, index) => signed({ ...earlier, receiptKey: `second-extra-${index}` })));
  assert.equal((await action('channel-a', 'gateway', 'reportDelivery', {
    commandId: randomUUID(), operationId: secondPermit.permit.operationId, dispatchGeneration: secondPermit.permit.dispatchGeneration,
    receiptKey: 'second-receipt', evidence: { kind: 'accepted', evidenceRef: 'platform/second-send', platformMessageId: 'second-send' },
  })).status, 'RESOLVED');
  assert.equal((await signed(earlier)).data.status, 'RESOLVED');
  await eventually(() => f.runtime('/execution-status'), value => value.data.unattachedReceipts === 0, 'Earlier receipts linked across batches');

  const reconcile = recovered.purpose === 'RECONCILE' ? recovered : await claim('channel-a', 'DELIVERY');
  assert.equal(reconcile.purpose, 'RECONCILE');
  assert.equal(reconcile.existingOperation.operationId, operationId);
  assert.deepEqual(reconcile.existingOperation.target, permit.permit.target);
  assert.equal((await action('channel-a', 'gateway', 'authorizeDispatch', { ...lease(reconcile), operationId })).kind, 'not-permitted');
  assert.equal((await action('channel-a', 'gateway', 'checkpoint', key)).cursor, 'two');
  assert.deepEqual(await action('channel-a', 'gateway', 'advanceCheckpoint', {
    ...key, commandId: randomUUID(), expectedVersion: '0', cursor: 'wrong',
  }), { error: 'STATE_CONFLICT' });
  assert.deepEqual(await firstInput.admit(), { ...committed, kind: 'duplicate' });

  const followUp = { participantRef: 'owner', sourceMessageKey: 'follow-up', text: 'Another turn on the same thread', refs: [],
    replyRoute: { ...permit.permit.target, replyToRef: 'follow-up' } };
  assert.equal((await action('channel-a', 'gateway', 'admit', followUp)).kind, 'committed');
  const followInput = await claim('agent', 'RESOLVE_INPUT');
  assert.equal((await action('agent', 'work', 'report', { ...lease(followInput), outcome: 'SUCCEEDED', result: { kind: 'chat' } })).status, 'SUCCEEDED');
  const followTurn = await claim('agent', 'REPLY');
  assert(!initialTurnIds.has(followTurn.work.turnId));
  assert.equal((await action('agent', 'work', 'report', { ...lease(followTurn), outcome: 'SUCCEEDED',
    result: { text: followUp.text, artifactVersionIds: [] } })).status, 'SUCCEEDED');
  const followDelivery = await claim('channel-a', 'DELIVERY');
  const followId = followDelivery.existingOperation.operationId;
  assert.notEqual(followId, operationId);
  assert.deepEqual(await action('channel-a', 'gateway', 'authorizeDispatch', { ...lease(followDelivery), operationId: followId }),
    { kind: 'not-permitted', reason: 'RESOURCE_BUSY' });

  const payload = { kind: 'receipt', operationId, receiptKey: 'first-receipt', dispatchGeneration: permit.permit.dispatchGeneration,
    evidenceRef: 'platform/first-send', outcome: 'SUCCEEDED', effect: 'APPLIED' };
  const ingress = await signed(payload);
  assert.equal(ingress.data.status, 'RESOLVED');
  const unblocked = await claim('channel-a', 'DELIVERY');
  assert.equal(unblocked.existingOperation.operationId, followId);
  const followPermit = await action('channel-a', 'gateway', 'authorizeDispatch', { ...lease(unblocked), operationId: followId });
  assert.equal(followPermit.kind, 'permitted');
  assert.equal(followPermit.permit.target.threadRef, permit.permit.target.threadRef);
  assert.equal((await action('channel-a', 'gateway', 'reportDelivery', { commandId: randomUUID(), operationId: followId,
    dispatchGeneration: followPermit.permit.dispatchGeneration, receiptKey: 'follow-up-receipt',
    evidence: { kind: 'accepted', evidenceRef: 'platform/follow-up' } })).status, 'RESOLVED');
  assert.deepEqual((await f.runtime('/execution-status')).data.operations, []);

  const before = await f.ready('fixture.channel-a', 'ACTIVE');
  f.action('fixture.channel-a', '', 'flood', null, true);
  const afterFlood = await f.ready('fixture.channel-a', 'ACTIVE', row => row.generation !== before.generation);
  f.action('fixture.channel-a', '', 'memory', null, true);
  const afterMemory = await f.ready('fixture.channel-a', 'ACTIVE', row => row.generation !== afterFlood.generation);
  f.action('fixture.channel-a', '', 'hang', null, true);
  const isolated = await f.ready('fixture.channel-a', 'BLOCKED', row => row.failures === 4);
  assert.equal(isolated.blockedReason, 'HEARTBEAT_TIMEOUT');
  assert.equal(isolated.generation, afterMemory.generation);
  await f.extensionCommand('fixture.channel-a', 'RETRY', isolated.version);
  const active = await f.ready('fixture.channel-a', 'ACTIVE', row => row.generation !== isolated.generation);
  await f.extensionCommand('fixture.channel-a', 'DISABLE', active.version);
  await f.ready('fixture.channel-a', 'DISABLED');
  const parallel = await sendInput('channel-b', f.connectorB, 'independent').admit();
  assert.equal(parallel.kind, 'committed');
  const browser = await f.api('/inputs', { method: 'POST', payload: { inputId: randomUUID(), viewId: randomUUID(),
    focus: { scopeId: null, focusSeq: '0' }, target: null, refs: [], text: 'Browser stays available' } });
  assert.equal(browser.status, 202);
  assert.equal((await f.runtime('/health')).data.authority, 'READY');
});

test('private credentials survive config reload, while JSONL preserves the one-time permit and original route', {
  skip: process.platform !== 'win32', timeout: 45_000,
}, async t => {
  const f = await fixture(t, { limits: { leaseMs: 8000 } });
  await Promise.all(['fixture.agent', 'fixture.channel-a'].map(f.activate));
  const credentialRef = 'fixture-model-key';
  const apiKey = 'fixture-apikey-169385-unique-private';
  const connectorId = f.config.modelConnectorId;
  const status = await f.runtime('/config/credentials/' + credentialRef, { method: 'PUT', payload: {
    connectorId, extensionId: 'fixture.agent', apiKey,
  } });
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.deepEqual(status.data, { credentialRef, state: 'CONFIGURED' });
  const managed = await f.command('connector.put', { kind: 'model', settings: { label: 'Fixture model' }, credentialRef });
  assert.equal(managed.status, 200, JSON.stringify(managed.data));
  assert.equal(managed.data.targetId, connectorId);
  const otherConnector = randomUUID();
  const rejectedReference = await f.runtime('/config/credentials/' + apiKey, { method: 'PUT', payload: {
    connectorId: otherConnector, extensionId: 'fixture.agent', apiKey,
  } });
  assert.equal(rejectedReference.status, 400);
  assert(!JSON.stringify(rejectedReference.data).includes(apiKey));
  assert.equal((await f.runtime('/config/credentials/other-model', { method: 'PUT', payload: {
    connectorId: otherConnector, extensionId: 'fixture.agent', apiKey: 'distinct-private-key-123456789',
  } })).status, 200);
  assert.equal((await f.command('connector.put', { kind: 'model', settings: { label: 'Other model' }, credentialRef: 'other-model' })).status, 200);
  const grant = await f.command('grant.put', { connectorId: f.connectorA, resourceScope: '*', actions: ['channel.send'],
    limits: { maxDispatches: 1 }, expiresAt: new Date(Date.now() + 90_000).toISOString() });
  assert.equal(grant.status, 200, JSON.stringify(grant.data));
  const routeA = route(f.connectorA, 'journal');
  const request = { participantRef: 'owner', sourceMessageKey: 'journal-permit', replyRoute: routeA, text: 'Ordinary channel input', refs: [] };
  const hostPort = (name, port, method, data) => f.action('fixture.' + name, port, method, data);
  const admitted = await hostPort('channel-a', 'gateway', 'admit', request);
  assert.equal(admitted.kind, 'committed');
  const claim = (name, kind) => eventually(() => hostPort(name, 'work', 'claim', randomUUID()),
    value => value?.work?.kind === kind, `Claim ${kind}`);
  const resolving = await claim('agent', 'RESOLVE_INPUT');
  const scoped = { connectorId, credentialRef, attempt: { attemptId: resolving.attemptId, leaseToken: resolving.leaseToken } };
  assert.deepEqual(await hostPort('agent', 'credentials', 'read', scoped), { apiKey });
  assert.deepEqual(await hostPort('agent', 'credentials', 'read', { ...scoped, credentialRef: 'other-model', connectorId: otherConnector }),
    { error: 'FORBIDDEN' });
  assert.deepEqual(await hostPort('channel-a', 'credentials', 'read', scoped), { error: 'FORBIDDEN' });
  assert.deepEqual(await hostPort('agent', 'credentials', 'read', { ...scoped, attempt: undefined }), { error: 'FORBIDDEN' });
  const rotatedKey = 'fixture-rotated-apikey-462159-private';
  assert.equal((await f.runtime('/config/credentials/' + credentialRef, { method: 'PUT', payload: {
    connectorId, extensionId: 'fixture.agent', apiKey: rotatedKey,
  } })).status, 200);
  const contaminated = await hostPort('channel-a', 'gateway', 'admit', { ...request, sourceMessageKey: 'contaminated', text: apiKey });
  assert.deepEqual(contaminated, { kind: 'rejected', code: 'FORBIDDEN' });
  assert.deepEqual(await hostPort('agent', 'work', 'report', { ...lease(resolving), outcome: 'SUCCEEDED', result: { kind: 'chat' } }),
    { status: 'SUCCEEDED' });
  const reply = await claim('agent', 'REPLY');
  assert.deepEqual(await hostPort('agent', 'work', 'report', { ...lease(reply), outcome: 'SUCCEEDED',
    result: { text: 'Saved reply', artifactVersionIds: [] } }), { status: 'SUCCEEDED' });
  const delivery = await claim('channel-a', 'DELIVERY');
  const operationId = delivery.existingOperation.operationId;
  const permit = await hostPort('channel-a', 'gateway', 'authorizeDispatch', { ...lease(delivery), operationId });
  assert.equal(permit.kind, 'permitted', JSON.stringify(permit));
  assert.deepEqual(permit.permit.target, routeA);

  await f.restart(undefined, { reloadConfig: true });
  await Promise.all(['fixture.agent', 'fixture.channel-a'].map(id => f.ready(id, 'ACTIVE')));
  const recovered = await claim('channel-a', 'DELIVERY');
  assert.equal(recovered.purpose, 'RECONCILE');
  assert.equal(recovered.existingOperation.operationId, operationId);
  assert.deepEqual(recovered.existingOperation.target, routeA);
  assert.equal((await hostPort('channel-a', 'gateway', 'authorizeDispatch', { ...lease(recovered), operationId })).kind, 'not-permitted');
  assert.deepEqual(await hostPort('channel-a', 'gateway', 'admit', request), { ...admitted, kind: 'duplicate' });
  const afterReload = await hostPort('channel-a', 'gateway', 'admit', { ...request, sourceMessageKey: 'after-reload' });
  assert.equal(afterReload.kind, 'committed');
  const afterLease = await claim('agent', 'RESOLVE_INPUT');
  assert.deepEqual(await hostPort('agent', 'credentials', 'read', { connectorId, credentialRef,
    attempt: { attemptId: afterLease.attemptId, leaseToken: afterLease.leaseToken } }), { apiKey: rotatedKey });
  const metadata = await f.runtime('/config/credentials');
  assert.deepEqual(metadata.data.items.find(item => item.credentialRef === credentialRef),
    { credentialRef, connectorId, extensionId: 'fixture.agent', state: 'CONFIGURED' });
  assert.equal((await f.api('/capabilities')).data.configuredConnectors.find(item => item.id === connectorId).credentialRef, credentialRef);
  for (const name of ['events.jsonl', 'snapshot.json']) {
    const bytes = await readFile(join(f.journalDirectory, name), 'utf8');
    assert(!bytes.includes(apiKey));
    assert(!bytes.includes(rotatedKey));
    assert(bytes.includes(credentialRef));
  }
  assert.equal(JSON.parse(await readFile(join(f.config.dataDirectory, 'config.json'), 'utf8')).credentials[credentialRef].apiKey, rotatedKey);
});

test('a signed-in channel preserves an unavailable task reference and holds intake in its bound workspace', {
  skip: process.platform !== 'win32', timeout: 25_000,
}, async t => {
  const otherWorkspace = randomUUID();
  const f = await fixture(t, { extraWorkspaces: [otherWorkspace] });
  await Promise.all([f.activate('fixture.agent'), f.activate('fixture.channel-a')]);
  const { data } = await f.api('/workbench', { workspace: otherWorkspace });
  const scope = { workspace: otherWorkspace, headers: { 'x-workspace-epoch': data.streamEpoch } };
  const task = await f.api('/commands', { ...scope, method: 'POST', payload: { commandId: randomUUID(), type: 'task.create',
    args: { title: 'Task in other workspace', objective: 'Keep task private', inputRefs: [], constraints: [],
      acceptance: { criteria: [], outputs: [], reviewRequired: false } } } });
  assert.equal(task.status, 200);
  const taskId = task.data.targetId;
  const refs = [{ kind: 'task', id: taskId }];
  const input = { participantRef: 'owner', sourceMessageKey: 'same-source-key', replyRoute: route(f.connectorA, 'private-task'),
    text: 'Discuss the referenced task', refs };
  const admit = () => f.action('fixture.channel-a', 'gateway', 'admit', input);
  const receipt = await admit();
  assert.equal(receipt.kind, 'committed', JSON.stringify(receipt));
  const pending = await f.api(`/inputs/${receipt.inputId}?include=content`);
  assert.equal(pending.data.status, 'NEEDS_TARGET');
  assert.equal(pending.data.targetIssue, 'SCOPE_OR_REFERENCE_UNAVAILABLE');
  assert.deepEqual(pending.data.refs, refs);
  assert.equal((await f.api(`/inputs/${receipt.inputId}`, scope)).status, 404);
  assert.equal((await f.api(`/tasks/${taskId}/runs`)).status, 404);
  assert.equal((await f.api(`/tasks/${taskId}/runs`, scope)).status, 200);
  assert.equal(await f.action('fixture.agent', 'work', 'claim', randomUUID()), null);
  await f.restart();
  await f.ready('fixture.channel-a', 'ACTIVE');
  assert.deepEqual(await admit(), { ...receipt, kind: 'duplicate' });
  assert.equal((await f.api(`/inputs/${receipt.inputId}`)).data.status, 'NEEDS_TARGET');
});
