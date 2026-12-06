import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { gatewayFixture } from '../fixtures/gateway-live-platform.mjs';
import { eventually, lease } from '../fixtures/host.mjs';

const hostOptions = { skip: process.platform !== 'win32', timeout: 60_000 };
const deliveryClaim = claim => ({ ...lease(claim), operationId: claim.existingOperation.operationId });
const reconcileWith = (claim, operation) => ({
  operationId: operation.operationId, dispatchGeneration: operation.dispatchGeneration,
  attemptId: claim.attemptId, leaseToken: claim.leaseToken,
});

test('live host persists signed webhook input, resumes its cursor, and sends to the original thread', hostOptions, async (t) => {
  const f = await gatewayFixture(t);
  await Promise.all(['fixture.agent', 'fixture.channel-a'].map(f.activate));
  const input = { id: 'native-1', thread: 'thread-1', text: 'First original question' };
  assert.equal((await f.webhook('a', input, { signatureFrom: 'b' })).status, 401);
  assert.deepEqual(f.acknowledged, []);
  assert.deepEqual(await f.webhook('a', input, { dropAdmission: true }), { status: 503, result: { kind: 'unknown' } });
  const pendingInputs = async () => (await f.api('/workbench')).data.pendingInputs;
  const [admitted] = await eventually(pendingInputs, rows => rows.length === 1, 'Webhook committed during response loss');
  assert.deepEqual(f.acknowledged, []);
  const logged = f.journalInput(f.config.workspaceId, admitted.inputId);
  assert.equal(logged.connector_id, f.connectorA);
  assert.equal(logged.source_message_key, input.id);
  assert.equal(JSON.parse(logged.reply_route).threadRef, input.thread);

  const streamKey = 'native-feed';
  f.pages.set('native-feed', [
    { cursor: '1', ...f.signed({ id: 'unauthorized', thread: 'no-access', text: 'Rejected', participant: 'unbound' }) },
    { cursor: '2', ...f.signed({ id: 'native-2', thread: 'thread-2', text: 'Second original question' }) },
  ]);
  assert.deepEqual(await f.action('a', 'poll', { streamKey, stopBeforeCursor: '2' }), { error: 'Checkpoint interrupted before commit' });
  const later = (await pendingInputs()).find(row => row.inputId !== admitted.inputId);
  assert.ok(later.inputId);
  assert.deepEqual(f.dispositions(), [{ name: 'fixture.channel-a', id: 'unauthorized', code: 'FORBIDDEN' }]);
  await f.restart();
  await Promise.all(['fixture.agent', 'fixture.channel-a'].map(id => f.ready(id, 'ACTIVE')));
  assert.deepEqual(f.dispositions(), [{ name: 'fixture.channel-a', id: 'unauthorized', code: 'FORBIDDEN' }]);
  const replay = await f.webhook('a', input);
  assert.deepEqual(replay, { status: 202, result: { kind: 'duplicate', inputId: admitted.inputId, receivedSeq: admitted.receivedSeq } });
  assert.ok(f.acknowledged[0].durableInputs.includes(admitted.inputId));
  assert.equal((await f.webhook('a', { ...input, text: 'Mutated' })).status, 409);
  const checkpoint = () => f.port('channel-a', 'gateway', 'checkpoint', { connectorId: f.connectorA, streamKey });
  assert.equal((await checkpoint()).cursor, '1');
  assert.deepEqual(await f.action('a', 'poll', { streamKey }), [
    { kind: 'duplicate', inputId: later.inputId, receivedSeq: later.receivedSeq },
  ]);
  assert.equal((await checkpoint()).cursor, '2');
  assert.deepEqual(await f.action('a', 'poll', { streamKey }), []);
  assert.deepEqual(f.acknowledged.map(({ id }) => id), [input.id]);

  await f.authorizeSends(f.connectorA);
  f.modes.set('thread-2', 'missing-thread');
  await f.completeReplies(2);
  const cursor = (await f.api('/workbench')).data;
  const results = new Map();
  const notifications = new Map();
  for (let i = 0; i < 2; i += 1) {
    const work = await f.claim('channel-a', 'DELIVERY');
    const claim = deliveryClaim(work);
    if (i === 0) {
      assert.equal((await f.action('a', 'publish', { claim, wrongConnector: f.connectorB })).kind, 'not-permitted');
      assert.equal((await f.operation(claim.operationId, 'PREPARED')).dispatchGeneration, '0');
      assert.deepEqual(f.sent, []);
    }
    notifications.set(claim.operationId, work.work.notificationId);
    const result = await f.action('a', 'publish', { claim });
    assert.equal(result.kind, 'evidence', JSON.stringify(result));
    results.set(claim.operationId, result.evidence.kind);
  }
  assert.deepEqual(f.sent.map(permit => [permit.target.threadRef, permit.target.replyToRef, permit.target.conversationRef, permit.payload.text,
    permit.target.connectorId, results.get(permit.operationId)]).sort(), [
    ['thread-1', 'native-1', 'fixture-webhook', 'Reply to First original question', f.connectorA, 'accepted'],
    ['thread-2', 'native-2', 'fixture-webhook', 'Reply to Second original question', f.connectorA, 'not-sent'],
  ]);
  const terminal = await f.terminalNotifications(cursor, [...notifications.values()]);
  for (const permit of f.sent) {
    assert.equal(terminal.get(notifications.get(permit.operationId)), permit.target.threadRef === 'thread-1' ? 'SENT' : 'FAILED');
  }
  assert.equal(await f.port('channel-a', 'work', 'claim', randomUUID()), null);
  assert.deepEqual((await f.runtime('/execution-status')).data.operations, []);
});

test('live host saves a shared page cursor only after the whole group is durable', hostOptions, async t => {
  const f = await gatewayFixture(t);
  await f.activate('fixture.channel-a');
  const streamKey = 'shared-page-cursor';
  const cursor = 'end-of-page';
  const first = { cursor, ...f.signed({ id: 'page-first', thread: 'thread', text: 'First on the page' }) };
  const second = { id: 'page-second', thread: 'thread', text: 'Second on the page' };
  const checkpoint = () => f.port('channel-a', 'gateway', 'checkpoint', { connectorId: f.connectorA, streamKey });
  f.pages.set(streamKey, [first, { cursor, ...f.signed(second, 'b') }]);
  assert.deepEqual(await f.action('a', 'poll', { streamKey }), []);
  assert.equal(await checkpoint(), null);

  f.pages.set(streamKey, [first, { cursor, ...f.signed(second) }]);
  const partial = await f.action('a', 'poll', { streamKey, unavailableInput: 'page-second' });
  assert.equal(partial[0].kind, 'committed');
  assert.equal(partial[1].kind, 'unavailable');
  assert.equal(await checkpoint(), null);
  const replay = await f.action('a', 'poll', { streamKey });
  assert.deepEqual(replay[0], { ...partial[0], kind: 'duplicate' });
  assert.equal(replay[1].kind, 'committed');
  assert.equal((await checkpoint()).cursor, cursor);
  assert.deepEqual(await f.action('a', 'poll', { streamKey }), []);
});

test('live host reconciles lost authorization and lost platform replies on the original operation', hostOptions, async (t) => {
  const f = await gatewayFixture(t);
  await Promise.all(['fixture.agent', 'fixture.channel-a'].map(f.activate));
  await f.authorizeSends(f.connectorA);
  assert.equal((await f.webhook('a', { id: 'loss', thread: 'loss-thread', text: 'Loss and recovery' })).status, 202);
  await f.completeReplies();
  const firstClaim = await f.claim('channel-a', 'DELIVERY');
  const original = deliveryClaim(firstClaim);
  assert.deepEqual(await f.action('a', 'publish', { claim: original, dropPermit: true }), {
    kind: 'authorization-unknown', operationId: original.operationId,
  });
  await f.operation(original.operationId, 'DISPATCHED');
  assert.equal((await f.action('a', 'publish', { claim: original })).kind, 'not-permitted');
  assert.deepEqual(f.sent, []);

  await f.restart();
  await f.ready('fixture.channel-a', 'ACTIVE');

  const reconcile = await f.claim('channel-a', 'DELIVERY');
  assert.equal(reconcile.purpose, 'RECONCILE');
  assert.equal(reconcile.existingOperation.operationId, original.operationId);
  const beforeRetry = await f.operation(original.operationId, 'RECONCILE');
  assert.equal((await f.action('a', 'publish', { claim: deliveryClaim(reconcile) })).kind, 'not-permitted');
  assert.equal((await f.action('a', 'reconcile', reconcileWith(reconcile, beforeRetry))).status, 'RECONCILE');
  assert.deepEqual(f.sent, []);
  f.receipts.set(f.receiptKey(beforeRetry), { kind: 'not-sent', code: 'CONFIRMED_NEVER_SENT', retryable: true });
  const checked = await f.claim('channel-a', 'DELIVERY');
  assert.equal((await f.action('a', 'reconcile', reconcileWith(checked, beforeRetry))).status, 'PREPARED');

  f.modes.set('loss-thread', 'lose-response');
  const retry = await f.claim('channel-a', 'DELIVERY');
  const claim = deliveryClaim(retry);
  assert.equal(claim.operationId, original.operationId);
  const unknown = await f.action('a', 'publish', { claim });
  assert.deepEqual(unknown, {
    kind: 'evidence', operationId: original.operationId, dispatchGeneration: '2',
    evidence: { kind: 'unknown', reason: 'PLATFORM_RESPONSE_LOST' },
  });
  const pending = await f.operation(original.operationId, 'RECONCILE');
  assert.equal(pending.dispatchGeneration, unknown.dispatchGeneration);
  assert.equal((await f.action('a', 'publish', { claim })).kind, 'not-permitted');
  const confirmed = await f.claim('channel-a', 'DELIVERY');
  assert.equal((await f.action('a', 'reconcile', reconcileWith(confirmed, pending))).status, 'RESOLVED');
  assert.deepEqual(f.sent.map(permit => [permit.operationId, permit.target.threadRef]), [[original.operationId, 'loss-thread']]);
  assert.equal(retry.existingOperation.paramsDigest, firstClaim.existingOperation.paramsDigest);
  assert.deepEqual((await f.runtime('/execution-status')).data.operations, []);
});

test('live host isolates a channel that exits after sending and accepts the original receipt on restart', hostOptions, async (t) => {
  const f = await gatewayFixture(t, { limits: { restartLimit: 1 } });
  const [, original, parallel] = await Promise.all(['fixture.agent', 'fixture.channel-a', 'fixture.channel-b'].map(f.activate));
  await f.authorizeSends(f.connectorA);
  assert.equal((await f.webhook('a', { id: 'hard-exit', thread: 'exit-thread', text: 'Survive channel exit' })).status, 202);
  await f.completeReplies();
  const claim = deliveryClaim(await f.claim('channel-a', 'DELIVERY'));
  f.modes.set('exit-thread', 'exit-after-send');
  f.action('a', 'publish', { claim }, true);
  const blocked = await f.ready('fixture.channel-a', 'BLOCKED', row => row.failures === 1);
  const pending = await f.operation(claim.operationId, 'RECONCILE');
  assert.equal((await f.webhook('b', { id: 'parallel', thread: 'separate-thread', text: 'Other channel works' })).status, 202);
  assert.equal((await f.ready('fixture.channel-b', 'ACTIVE')).generation, parallel.generation);
  assert.equal((await f.runtime('/health')).data.authority, 'READY');
  const browser = await f.api('/inputs', { method: 'POST', payload: {
    inputId: randomUUID(), viewId: randomUUID(), focus: { scopeId: null, focusSeq: '0' },
    target: null, refs: [], text: 'Workbench remains available',
  } });
  assert.equal(browser.status, 202);
  assert.equal((await f.ready('fixture.channel-a', 'BLOCKED')).generation, original.generation);
  await assert.rejects(fetch(`http://127.0.0.1:${f.endpoints.get('fixture.channel-a')}/webhook`, {
    signal: AbortSignal.timeout(1000),
  }), error => error.cause?.code === 'ECONNREFUSED');

  await f.extensionCommand('fixture.channel-a', 'RETRY', blocked.version);
  await f.ready('fixture.channel-a', 'ACTIVE', row => row.generation !== original.generation);
  const recovered = await f.claim('channel-a', 'DELIVERY');
  assert.equal(recovered.purpose, 'RECONCILE');
  assert.equal(recovered.existingOperation.operationId, claim.operationId);
  assert.equal((await f.action('a', 'publish', { claim: deliveryClaim(recovered) })).kind, 'not-permitted');
  assert.equal((await f.action('a', 'reconcile', reconcileWith(recovered, pending))).status, 'RESOLVED');
  assert.deepEqual(f.sent.map(permit => [permit.operationId, permit.target.threadRef]), [[claim.operationId, 'exit-thread']]);
});

test('live USGS and GitHub signals enter their bound workspaces without crossing workspace boundaries', {
  ...hostOptions, skip: hostOptions.skip || process.env.PA_TEST_PUBLIC_FEEDS !== '1',
}, async (t) => {
  const shared = randomUUID();
  const f = await gatewayFixture(t, { extraWorkspaces: [shared], githubWorkspace: shared });
  const personal = f.config.workspaceId;
  await Promise.all(['fixture.channel-a', 'fixture.channel-b'].map(f.activate));
  assert.deepEqual(await f.port('channel-b', 'gateway', 'checkpoint', {
    connectorId: f.connectorA, streamKey: 'foreign-source',
  }), { error: 'FORBIDDEN' });
  const signals = await Promise.all([f.action('a', 'feed', 'usgs'), f.action('b', 'feed', 'github')]);
  for (const signal of signals) {
    assert.equal(signal.result?.kind, 'committed', JSON.stringify(signal));
    assert.ok(signal.key && signal.text);
  }
  const scopes = [[0, 'usgs', 'a', personal, shared, f.connectorA], [1, 'github', 'b', shared, personal, f.connectorB]];
  for (const [index, source, channel, workspace, otherWorkspace, connectorId] of scopes) {
    const signal = signals[index];
    const inputPath = `/inputs/${signal.result.inputId}`;
    assert.equal((await f.api(inputPath, { workspace })).status, 200);
    assert.equal((await f.api(inputPath, { workspace: otherWorkspace })).status, 404);
    const inbox = await f.api('/workbench', { workspace });
    assert.deepEqual(inbox.data.pendingInputs.map(input => input.inputId), [signal.result.inputId]);
    const logged = f.journalInput(workspace, signal.result.inputId);
    assert.equal(logged.connector_id, connectorId);
    assert.equal(logged.source_message_key, `${source}:${signal.key}`);
    assert.equal(logged.text, signal.text);
    assert.equal(f.journalInput(otherWorkspace, signal.result.inputId), undefined);
    assert.deepEqual(await f.action(channel, 'feedReplay', { source, key: signal.key, text: signal.text }), {
      ...signal.result, kind: 'duplicate',
    });
  }
  assert.deepEqual(await f.action('b', 'feedReplay', { source: 'usgs', key: signals[0].key, text: signals[0].text }), {
    error: 'External feed does not belong to this connection',
  });

  const task = await f.command('task.create', {
    title: 'Personal follow-up', objective: 'Keep this task in the personal workspace', inputRefs: [], constraints: [],
    acceptance: { criteria: [], outputs: [], reviewRequired: false },
  });
  assert.equal(task.status, 200, JSON.stringify(task.data));
  const ref = { kind: 'task', id: task.data.targetId };
  const request = { id: 'task-ref', thread: 'task-thread', text: 'Follow up on the personal task', refs: [ref] };
  const accepted = await f.webhook('a', { ...request, workspaceId: shared });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.result.kind, 'committed');
  assert.deepEqual(JSON.parse(f.journalInput(personal, accepted.result.inputId).refs), [ref]);
  assert.equal((await f.api(`/inputs/${accepted.result.inputId}`, { workspace: shared })).status, 404);

  const blocked = await f.webhook('b', request);
  assert.equal(blocked.status, 202, JSON.stringify(blocked.result));
  assert.equal(blocked.result.kind, 'committed');
  assert.deepEqual((await f.webhook('b', request)).result, { ...blocked.result, kind: 'duplicate' });
  const conflict = await f.api(`/inputs/${blocked.result.inputId}`, { workspace: shared });
  assert.equal(conflict.data.status, 'NEEDS_TARGET');
  assert.equal(conflict.data.targetIssue, 'SCOPE_OR_REFERENCE_UNAVAILABLE');
  assert.equal((await f.api(`/inputs/${blocked.result.inputId}`, { workspace: personal })).status, 404);
  assert.equal((await f.api(`/tasks/${ref.id}/runs`, { workspace: shared })).status, 404);
  t.diagnostic(`USGS ${signals[0].key}, GitHub ${signals[1].key}`);
});
