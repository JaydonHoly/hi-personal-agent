import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { eventually, fixture, lease } from '../fixtures/host.mjs';
import { prepareRestoredWorkspace } from '../../packages/host/dist/index.js';
import { Store } from '../../packages/host/dist/storage/store.js';

test('a model saved before an external Agent is enabled keeps that Agent’s queued reply',
  { skip: process.platform !== 'win32' }, async t => {
    const f = await fixture(t, { limits: { leaseMs: 10_000 } });
    const settings = (await f.runtime('/config/model')).data;
    const save = await f.runtime('/config/model', { method: 'PUT', payload: {
      baseURL: 'http://127.0.0.1:1/v1', name: 'staged-model', apiKey: 'staged-model-fixture-key',
      expectedRevision: settings.revision,
    } });
    assert.equal(save.status, 200, JSON.stringify(save.data));
    assert.equal(save.data.restartRequired, true);
    await f.activate('fixture.agent');
    const id = randomUUID();
    assert.equal((await f.api('/inputs', { method: 'POST', payload: { inputId: id, viewId: randomUUID(),
      text: 'Queued for external Agent', refs: [], focus: { scopeId: null, focusSeq: '1' }, target: null } })).status, 202);
    const action = (method, payload) => f.action('fixture.agent', 'work', method, payload);
    const resolve = await eventually(() => action('claim', randomUUID()), claim =>
      claim?.work?.kind === 'RESOLVE_INPUT', 'External Agent claimed its original input');
    assert.equal(resolve.work.inputId, id);
    assert.equal((await action('report', { ...lease(resolve), outcome: 'SUCCEEDED', result: { kind: 'chat' } })).status, 'SUCCEEDED');
    const scopeId = (await f.api('/inputs/' + id)).data.boundScopeId;
    const originalTurn = (await f.api('/scopes/' + scopeId)).data.timeline.find(record => record.kind === 'turn').recordId;
    await f.restart(undefined, { reloadConfig: true });
    await f.ready('fixture.agent', 'ACTIVE');
    assert.equal((await f.runtime('/config/model')).data.managedExternally, true);
    const reply = await eventually(() => action('claim', randomUUID()), claim => claim?.work?.kind === 'REPLY',
      'External Agent retained its queued reply after restart');
    assert.equal(reply.work.turnId, originalTurn);
    assert.equal((await action('report', { ...lease(reply), outcome: 'SUCCEEDED',
      result: { text: 'Original Agent replied', artifactVersionIds: [] } })).status, 'SUCCEEDED');
  });

test('the host Agent keeps Bash effects on their original operation across restart and new turns', async t => {
  const requests = [];
  const key = 'synthetic-agent-model-key';
  const model = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.headers.authorization !== `Bearer ${key}` || req.url !== '/v1/chat/completions') {
      return res.writeHead(401).end();
    }
    const request = JSON.parse(body);
    requests.push(request);
    const last = request.messages.at(-1);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frame = (delta, finish_reason = null) =>
      res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
    if (last.role === 'tool') {
      if (JSON.parse(last.content).data?.kind === 'rejected') {
        frame({ content: 'Tool rejected.' }, 'stop');
      } else {
        frame({ content: 'Confirmed ' });
        frame({ content: 'effect.' }, 'stop');
      }
    } else if (last.content === 'Interrupted response') {
      frame({ content: 'Already committed.' });
      return res.end();
    } else {
      const target = last.content.includes('separate') ? 'separate' : 'shared';
      const args = JSON.stringify({ target, script: "printf 'synthetic write\\n'" });
      frame({ tool_calls: [{ index: 0, id: 'same-provider-id', function: { name: 'bash', arguments: args.slice(0, 13) } }] });
      frame({ tool_calls: [{ index: 0, function: { arguments: args.slice(13) } }] }, 'tool_calls');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    model.closeAllConnections();
    return new Promise(resolve => model.close(resolve));
  });

  const connectorId = randomUUID();
  const credentialRef = 'synthetic-model';
  const f = await fixture(t, { extensions: false, limits: { leaseMs: 10_000 }, configure(config) {
    config.agent = {
      model: { baseURL: `http://127.0.0.1:${model.address().port}/v1`, name: 'synthetic' },
      system: 'Use the fixture tool.',
      bash: { connectorId, targets: ['shared', 'separate'] },
    };
    config.credentials = { [credentialRef]: { apiKey: key, workspaceId: config.workspaceId,
      connectorId: config.modelConnectorId, extensionId: 'personal-agent.agent' } };
  } });
  assert.equal((await f.command('connector.put', { kind: 'model', settings: {}, credentialRef })).status, 200);
  const reserved = await f.command('connector.put', { kind: 'mcp', settings: { capability: 'fixture.write', major: 1 } },
    { targetId: connectorId, expectedVersion: '0' });
  assert.equal(reserved.data.error.code, 'FORBIDDEN');
  const grant = await f.command('grant.put', { connectorId, resourceScope: '*', actions: ['bash.run'],
    limits: { maxDispatches: 6 }, expiresAt: new Date(Date.now() + 600_000).toISOString() });
  assert.equal(grant.status, 200, JSON.stringify(grant.data));
  async function pairBash() {
    const registered = await f.command('device.register', { kind: 'worker', label: 'Synthetic Bash adapter',
      capabilities: ['agent.plan', 'agent.tool.bash', 'fixture.write', `connector.${connectorId}`, `connector.${f.connectorA}`]
        .map(capability => ({ capability, major: 1 })) });
    assert.equal(registered.status, 200, JSON.stringify(registered.data));
    const id = registered.data.targetId;
    const paired = await f.api(`/devices/${id}/pair`, { method: 'POST', payload: { pairCode: registered.data.pairCode } });
    assert.equal(paired.status, 200);
    return { id, token: paired.data.token };
  }
  let device = await pairBash();
  const worker = (path, payload) => f.api(path, { method: 'POST', payload, headers: { authorization: `Bearer ${device.token}` } });
  const claim = () => worker(`/workers/${device.id}/claims`, { commandId: randomUUID() });
  const getClaim = purpose => eventually(claim, response => response.data?.purpose === purpose, `Bash ${purpose} claim`)
    .then(response => response.data);
  const permit = (work, reference = lease(work)) =>
    worker(`/operations/${work.existingOperation.operationId}/dispatch`, reference).then(response => response.data);
  const receipt = (operationId, dispatchGeneration, receiptKey, outcome, effect, reconciliation, externalRef) =>
    worker(`/operations/${operationId}/receipts`, { commandId: randomUUID(), connectorId, receiptKey, outcome, effect,
      dispatchGeneration, evidenceRef: receiptKey, reconciliation, externalRef });
  const viewId = randomUUID();

  async function send(text, scopeId = null) {
    const inputId = randomUUID();
    const payload = { inputId, viewId, focus: { scopeId, focusSeq: '0' }, target: scopeId ? { scopeId } : null, refs: [], text };
    assert.equal((await f.api('/inputs', { method: 'POST', payload })).status, 202);
    const input = await eventually(() => f.api(`/inputs/${inputId}`), response => response.data?.status === 'BOUND', 'Input bound');
    const scope = input.data.boundScopeId;
    const snapshot = (await f.api(`/scopes/${scope}`)).data;
    return { scope, turn: snapshot.timeline.find(item => item.kind === 'turn').recordId, payload };
  }
  const chunks = (id, state) => eventually(() => f.api(`/turns/${id}/chunks`),
    response => response.data?.status === state, `Turn reached ${state}`).then(response => response.data);
  const effectPath = target => join(f.directory, `effect-${target}.txt`);

  async function planStep(step) {
    const created = await f.command('task.create', { title: 'Synthetic task', objective: 'Track one approved write',
      inputRefs: [], constraints: [], acceptance: { criteria: [], outputs: [], reviewRequired: true } });
    assert.equal(created.status, 200);
    const plan = await getClaim('EXECUTE');
    assert.equal(plan.work.kind, 'PLAN');
    const { attemptId, ...reference } = lease(plan);
    const result = await worker(`/attempts/${attemptId}/report`, {
      ...reference, outcome: 'SUCCEEDED', result: { steps: [{ key: 'single', major: 1,
        dependsOn: [], outputKeys: [], required: true, retryLimit: 1, ...step }] },
    });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    const task = async () => (await f.api(`/tasks/${created.data.targetId}/runs`)).data.task;
    const cancel = async () => {
      const summary = await task();
      return f.command('task.cancel', { runId: summary.currentRunId }, { targetId: summary.id, expectedVersion: summary.version });
    };
    return { task, cancel, step: await getClaim('EXECUTE') };
  }
  function prepare(work, params = work.spec.params) {
    const { attemptId, ...reference } = lease(work);
    const { connectorId, action } = work.spec;
    return worker(`/attempts/${attemptId}/prepare-operation`, { ...reference, connectorId, actionKind: action, params });
  }

  const first = await send('First shared write');
  const job = await getClaim('EXECUTE');
  assert.deepEqual(job.work, { kind: 'TURN_TOOL', turnId: first.turn });
  assert.equal(job.spec.resourceKey, 'shared');
  const reference = lease(job);
  const original = await permit(job, reference);
  assert.equal(original.permitted, true);
  assert.equal((await permit(job, reference)).permitted, false);
  await appendFile(effectPath(original.params.target), original.operationId + '\n');
  assert.equal((await receipt(original.operationId, original.dispatchGeneration, 'missing-response', 'UNKNOWN', 'UNKNOWN')).data.status, 'RECONCILE');
  const firstReply = await chunks(first.turn, 'COMPLETED');
  assert.equal(firstReply.operations[0].status, 'RECONCILE');
  assert.match(firstReply.items.map(item => item.text).join(''), new RegExp(original.operationId));

  await f.restart();
  assert.equal((await f.api('/inputs', { method: 'POST', payload: first.payload })).status, 202);
  const review = await getClaim('RECONCILE');
  assert.equal(review.existingOperation.operationId, original.operationId);
  assert.equal((await permit(review)).permitted, false);
  const again = await send('Repeat shared write', first.scope);
  const blocked = await chunks(again.turn, 'COMPLETED');
  assert.notEqual(again.turn, first.turn);
  assert.equal(blocked.operations, undefined);
  assert.match(blocked.items.map(item => item.text).join(''), new RegExp(original.operationId));
  assert.equal((await claim()).status, 204);
  assert.equal(await readFile(effectPath('shared'), 'utf8'), original.operationId + '\n');
  const bypass = await planStep({ capability: 'agent.tool.bash', connectorId, action: 'bash.run', params: original.params,
    resourceKey: 'different-from-target' });
  assert.equal(bypass.step.work.kind, 'STEP');
  assert.equal((await prepare(bypass.step)).status, 403);
  assert.equal((await bypass.cancel()).status, 200);

  const other = await send('Write separate target', first.scope);
  const otherJob = await getClaim('EXECUTE');
  const otherPermit = await permit(otherJob);
  assert.equal(otherPermit.permitted, true);
  assert.equal(otherPermit.params.target, 'separate');
  await appendFile(effectPath(otherPermit.params.target), otherPermit.operationId + '\n');
  assert.equal((await receipt(otherPermit.operationId, otherPermit.dispatchGeneration, 'separate-result', 'SUCCEEDED', 'APPLIED')).data.status, 'RESOLVED');
  const complete = await chunks(other.turn, 'COMPLETED');
  assert.equal(complete.items.toReversed().map(item => item.text).join(''), 'Confirmed effect.');
  assert.equal(complete.operations[0].operationId, otherPermit.operationId);

  assert.match(await readFile(effectPath('shared'), 'utf8'), new RegExp(`^${original.operationId}\n$`));
  assert.equal((await receipt(original.operationId, undefined, 'missing-generation', 'SUCCEEDED', 'APPLIED')).status, 400);
  assert.equal((await f.api(`/turns/${first.turn}/chunks`)).data.operations[0].status, 'RECONCILE');
  assert.equal((await f.command('device.revoke', {}, { targetId: device.id })).status, 200);
  const bash = f.config.agent.bash;
  const channelKey = 'synthetic-retired-bash-channel-key';
  await f.restart(() => {
    delete f.config.agent.bash;
    f.config.channels[connectorId] = { extensionId: 'fixture.retired', participants: {}, receiptToken: channelKey };
    prepareRestoredWorkspace(f.journalDirectory, f.config.workspaceId, f.config.ownerId);
  });
  const channelClaim = { kind: 'receipt', operationId: original.operationId, dispatchGeneration: original.dispatchGeneration,
    receiptKey: 'wrong-channel', evidenceRef: 'fixture', outcome: 'SUCCEEDED', effect: 'APPLIED' };
  const signature = createHmac('sha256', channelKey).update(connectorId + '\n').update(JSON.stringify(channelClaim)).digest('hex');
  assert.equal((await f.api(`/connectors/${connectorId}/ingress`, { method: 'POST', payload: channelClaim,
    headers: { 'x-personal-agent-signature': `sha256=${signature}` } })).status, 403);
  device = await pairBash();
  const replacement = await getClaim('RECONCILE');
  assert.equal(replacement.existingOperation.operationId, original.operationId);
  assert.equal((await permit(replacement)).permitted, false);
  const reconciliation = { attemptId: replacement.attemptId, leaseToken: replacement.leaseToken };
  const wrongGeneration = String(BigInt(original.dispatchGeneration) + 1n);
  assert.equal((await receipt(original.operationId, wrongGeneration, 'wrong-generation', 'SUCCEEDED', 'APPLIED',
    reconciliation)).data.status, 'RECONCILE');
  const proof = await receipt(original.operationId, original.dispatchGeneration, 'verified-resource-log', 'SUCCEEDED', 'APPLIED',
    reconciliation, 'fixture-resource-write');
  assert.equal(proof.data.status, 'RESOLVED');
  const verified = (await f.api(`/turns/${first.turn}/chunks`)).data.operations[0];
  assert.deepEqual([verified.operationId, verified.status, verified.effect, verified.externalRef],
    [original.operationId, 'RESOLVED', 'APPLIED', 'fixture-resource-write']);
  assert(verified.receiptEvidence.some(item => item.evidenceRef === 'verified-resource-log' &&
    item.dispatchGeneration === original.dispatchGeneration && item.effect === 'APPLIED'));

  assert.equal((await f.runtime('/dispatch-control', { method: 'POST', payload: { commandId: randomUUID(), mode: 'RESUME' } })).status, 200);
  const legacy = await planStep({ capability: 'agent.tool.bash', connectorId: f.connectorA, action: 'fixture.write',
    params: { target: 'legacy-resource' }, resourceKey: 'legacy-resource' });
  const prepared = await prepare(legacy.step);
  assert.equal(prepared.status, 200);
  assert.equal((await prepare(legacy.step)).data.operationId, prepared.data.operationId);
  assert.equal((await prepare(legacy.step, { target: 'different-resource' })).data.error.code, 'OPERATION_CONFLICT');
  assert.equal((await legacy.cancel()).status, 200);
  await f.restart(() => {
    delete f.config.channels[connectorId];
    f.config.agent.bash = bash;
  });
  const resumedView = (await f.api('/workbench')).data;
  const resumedCursor = `${resumedView.streamEpoch}:${resumedView.asOfSeq}`;
  const next = await send('New shared write after reconciliation', first.scope);
  const nextJob = await getClaim('EXECUTE');
  assert.equal(nextJob.work.turnId, next.turn);
  assert.equal((await f.command('device.revoke', {}, { targetId: device.id })).status, 200);
  device = await pairBash();
  const reclaimed = await getClaim('EXECUTE');
  assert.equal(reclaimed.existingOperation.operationId, nextJob.existingOperation.operationId);
  const nextPermit = await permit(reclaimed);
  assert.equal(nextPermit.permitted, true);
  assert.notEqual(nextPermit.operationId, original.operationId);
  await appendFile(effectPath(nextPermit.params.target), nextPermit.operationId + '\n');
  await receipt(nextPermit.operationId, nextPermit.dispatchGeneration, 'new-shared-result', 'SUCCEEDED', 'APPLIED');
  await chunks(next.turn, 'COMPLETED');

  const ordinaryGrant = await f.command('grant.put', { connectorId: f.connectorA, resourceScope: '*', actions: ['fixture.write'],
    limits: { maxDispatches: 1 }, expiresAt: new Date(Date.now() + 600_000).toISOString() });
  assert.equal(ordinaryGrant.status, 200);
  const task = await planStep({ capability: 'fixture.write', connectorId: f.connectorA, action: 'fixture.write',
    params: { target: 'plan-resource' }, resourceKey: 'plan-resource' });
  const planned = await prepare(task.step);
  assert.equal(planned.status, 200, JSON.stringify(planned.data));
  const taskScope = (await task.task()).homeScopeId;
  const activeTurn = await send('Write separate target in task', taskScope);
  const active = await getClaim('EXECUTE');
  const activePermit = await permit(active);
  assert.equal(activePermit.permitted, true);
  await receipt(activePermit.operationId, activePermit.dispatchGeneration, 'task-bash-unknown', 'UNKNOWN', 'UNKNOWN');
  await chunks(activeTurn.turn, 'COMPLETED');
  const ordinaryPermit = await worker(`/operations/${planned.data.operationId}/dispatch`, lease(task.step));
  assert.equal(ordinaryPermit.data.permitted, true, JSON.stringify(ordinaryPermit.data));
  assert.equal((await worker(`/operations/${ordinaryPermit.data.operationId}/receipts`, {
    commandId: randomUUID(), connectorId: f.connectorA, dispatchGeneration: ordinaryPermit.data.dispatchGeneration,
    receiptKey: 'plan-result', evidenceRef: 'plan-result', outcome: 'SUCCEEDED', effect: 'APPLIED',
  })).data.status, 'RESOLVED');
  const queuedTurn = await send('Queue a new shared write in task', taskScope);
  const queued = await chunks(queuedTurn.turn, 'COMPLETED');
  assert.equal(queued.operations[0].status, 'PREPARED');
  assert.equal((await task.cancel()).status, 200);
  assert.equal((await task.task()).status, 'CANCELLING');
  const cancelled = (await f.api(`/turns/${queuedTurn.turn}/chunks`)).data.operations[0];
  assert.deepEqual([cancelled.status, cancelled.outcome, cancelled.effect], ['RESOLVED', 'CANCELLED', 'NONE']);
  assert.equal((await receipt(activePermit.operationId, activePermit.dispatchGeneration, 'task-bash-proof', 'SUCCEEDED', 'APPLIED')).data.status, 'RESOLVED');
  assert.equal((await task.task()).status, 'CANCELLED');

  const failing = await planStep({ capability: 'fixture.write', action: 'fixture.compute' });
  const failureTurn = await send('Write separate target while plan runs', (await failing.task()).homeScopeId);
  const queuedBeforeFailure = await chunks(failureTurn.turn, 'COMPLETED');
  assert.equal(queuedBeforeFailure.operations[0].status, 'PREPARED');
  const { attemptId, ...failedLease } = lease(failing.step);
  assert.equal((await worker(`/attempts/${attemptId}/report`, { ...failedLease, outcome: 'FAILED' })).status, 200);
  assert.equal((await failing.task()).status, 'WAITING_EXTERNAL');
  const unfinished = await permit(await getClaim('EXECUTE'));
  assert.equal(unfinished.permitted, true);
  assert.equal((await receipt(unfinished.operationId, unfinished.dispatchGeneration, 'plan-failure-unknown', 'UNKNOWN', 'UNKNOWN')).data.status, 'RECONCILE');
  assert.equal((await failing.task()).status, 'WAITING_EXTERNAL');
  assert.equal((await receipt(unfinished.operationId, unfinished.dispatchGeneration, 'plan-failure-proof', 'FAILED', 'NONE')).data.status, 'RESOLVED');
  assert.equal((await failing.task()).status, 'FAILED');
  const afterFailure = await send('Try another write after the task failed', failureTurn.scope);
  const rejected = await chunks(afterFailure.turn, 'COMPLETED');
  assert.equal(rejected.operations, undefined);
  assert.equal(rejected.items.map(item => item.text).join(''), 'Tool rejected.');

  const broken = await send('Interrupted response', first.scope);
  const partial = await chunks(broken.turn, 'FAILED');
  assert.equal(partial.failure.code, 'MODEL_FAILED');
  assert.equal(partial.items.map(item => item.text).join(''), 'Already committed.');
  assert.equal((await claim()).status, 204);
  assert.equal(requests.filter(request => request.messages.at(-1).content === 'First shared write').length, 1);
  assert.deepEqual(requests[0].tools.map(tool => tool.function.name), ['bash']);
  assert.equal(requests[0].messages[0].content, 'Use the fixture tool.');
  assert(requests.find(request => request.messages.at(-1).content === 'Repeat shared write')
    .messages.some(message => message.content === 'First shared write'));
  const changes = await f.api('/changes?after=' + resumedCursor, { signal: AbortSignal.timeout(5000) });
  const reader = changes.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let pending = '';
  let seq = BigInt(resumedView.asOfSeq);
  try {
    while (seq < BigInt(partial.asOfSeq)) {
      const { value, done } = await reader.read();
      if (done) break;
      const lines = (pending + decoder.decode(value, { stream: true })).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const event = JSON.parse(line.slice(6));
        if (!event.seq) continue;
        const next = BigInt(event.seq);
        assert.equal(next, seq + 1n);
        seq = next;
        if (event.kind === 'turn.changed' && event.objectId === queuedTurn.turn && seq > BigInt(queued.asOfSeq)) {
          events.push(event.data);
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  assert.deepEqual(events, [{ status: 'COMPLETED', lastChunkSeq: queued.lastChunkSeq }]);
  assert(!(await readFile(join(f.journalDirectory, 'events.jsonl'), 'utf8')).includes(key));

  await f.restart(() => {
    const store = new Store(f.journalDirectory, f.config.workspaceId, f.config.ownerId);
    try {
      store.transaction(() => store.run(`UPDATE operations SET effect='PARTIAL' WHERE workspace_id=:ws AND id=?`,
        unfinished.operationId));
    } finally { store.close(); }
    prepareRestoredWorkspace(f.journalDirectory, f.config.workspaceId, f.config.ownerId);
  });
  assert.equal((await failing.task()).status, 'WAITING_EXTERNAL');
  const recoveredTool = await getClaim('RECONCILE');
  assert.equal(recoveredTool.existingOperation.operationId, unfinished.operationId);
  const recoveryLease = { attemptId: recoveredTool.attemptId, leaseToken: recoveredTool.leaseToken };
  assert.equal((await receipt(unfinished.operationId, unfinished.dispatchGeneration, 'plan-failure-restored-proof', 'FAILED',
    'NONE', recoveryLease)).data.status, 'RESOLVED');
  assert.equal((await failing.task()).status, 'FAILED');
  assert.equal((await receipt(unfinished.operationId, unfinished.dispatchGeneration, 'late-partial', 'FAILED',
    'PARTIAL')).data.status, 'RECONCILE');
  assert.equal((await failing.task()).status, 'FAILED');

  const mcp = await f.command('connector.put', { kind: 'mcp', settings: { capability: 'fixture.write', major: 1 } });
  assert.equal(mcp.status, 200);
  const journalPath = join(f.journalDirectory, 'events.jsonl');
  let beforeConflict;
  await f.restart(async () => {
    const store = new Store(f.journalDirectory, f.config.workspaceId, f.config.ownerId);
    try {
      store.transaction(() => store.run(`UPDATE operations SET status='RESOLVED', effect='PARTIAL' WHERE workspace_id=:ws AND id=?`,
        unfinished.operationId));
    } finally {
      store.close();
    }
    beforeConflict = await readFile(journalPath);
    f.config.agent.bash.connectorId = mcp.data.targetId;
  }, { expectedAuthority: 'UNAVAILABLE' });
  assert.equal((await f.runtime('/health')).data.reason, 'CONNECTOR_CONFLICT');
  assert.deepEqual(await readFile(journalPath), beforeConflict);
  await f.restart(() => { f.config.agent.bash.connectorId = connectorId; });
  const saved = (await f.api('/capabilities')).data.mcpConnections.find(item => item.connectorId === mcp.data.targetId);
  assert.equal(saved.version, mcp.data.version);
});
