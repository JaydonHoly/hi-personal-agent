import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { appendFile, copyFile, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { eventually, fixture, lease } from '../fixtures/host.mjs';
import { createHost, prepareRestoredWorkspace } from '../../apps/host/dist/apps/host/src/index.js';

test('owner commands and input commit survive restart, with replay and expiring device leases', async t => {
  const f = await fixture(t, { extensions: false, limits: { leaseMs: 300 } });
  const value = { inputId: randomUUID(), viewId: randomUUID(), focus: { scopeId: null, focusSeq: '0' },
    target: null, text: 'Durable plain input', refs: [] };
  const start = await f.api('/workbench');
  const cursor = `${start.data.streamEpoch}:${start.data.asOfSeq}`;
  const wrongSession = await f.api('/workbench', { headers: { cookie: 'pa_session=bad' } });
  assert.equal(wrongSession.status, 401);
  const badOrigin = await f.api('/inputs', { method: 'POST', payload: value, headers: { origin: 'https://another.test' } });
  assert.equal(badOrigin.status, 403);
  const invalidFields = await f.api('/inputs', { method: 'POST', payload: { ...value, ownerId: randomUUID() } });
  assert.equal(invalidFields.status, 400);
  const committed = await f.api('/inputs', { method: 'POST', payload: value });
  assert.equal(committed.status, 202, JSON.stringify(committed.data));
  await f.restart();
  assert.deepEqual((await f.api('/inputs', { method: 'POST', payload: value })).data, committed.data);
  const altered = await f.api('/inputs', { method: 'POST', payload: { ...value, text: 'Altered' } });
  assert.equal(altered.data.error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await f.api('/inputs', { method: 'POST', payload: { ...value, inputId: randomUUID() },
    headers: { 'x-workspace-epoch': randomUUID() } })).data.error.code, 'RECOVERY_REQUIRED');

  const stream = await f.api('/changes?after=' + cursor, { signal: AbortSignal.timeout(3000) });
  const reader = stream.body.getReader();
  const { value: batch } = await reader.read();
  assert.match(Buffer.from(batch).toString('utf8'), new RegExp(`id: ${f.epoch()}:${committed.data.receivedSeq}`));
  await reader.cancel();
  assert.equal((await f.api(`/changes?after=${randomUUID()}:0`)).data.error.code, 'CURSOR_GONE');

  const device = await f.command('device.register', { kind: 'worker', label: 'Test',
    capabilities: [{ capability: 'agent.resolve', major: 1 }, { capability: 'agent.reply', major: 1 }] });
  assert.equal(device.status, 200, JSON.stringify(device.data));
  assert(!(await readFile(join(f.journalDirectory, 'events.jsonl'), 'utf8')).includes(device.data.pairCode));
  const deviceId = device.data.targetId;
  const pairPath = `/devices/${deviceId}/pair`;
  const paireq = { method: 'POST', payload: { pairCode: device.data.pairCode } };
  const pair = await f.api(pairPath, paireq);
  assert.equal(pair.status, 200);
  assert.equal((await f.api(pairPath, paireq)).status, 403);
  const work = (path, payload) => f.api(path, { method: 'POST', payload, headers: { authorization: `Bearer ${pair.data.token}` } });
  const claimant = () => work(`/workers/${deviceId}/claims`, { commandId: randomUUID() });
  const { data: first } = await claimant();
  assert.deepEqual(first.work, { kind: 'RESOLVE_INPUT', inputId: value.inputId });
  assert.equal(first.spec.inputId, value.inputId);
  await new Promise(resolve => setTimeout(resolve, 650));
  const late = lease(first);
  const report = (claim, extra) => {
    const { attemptId, ...ref } = lease(claim);
    return work(`/attempts/${attemptId}/report`, { ...ref, ...extra });
  };
  const old = await work(`/attempts/${late.attemptId}/report`, { commandId: late.commandId, leaseToken: late.leaseToken,
    outcome: 'SUCCEEDED', result: { kind: 'chat' } });
  assert.equal(old.data.error.code, 'LEASE_STALE');
  const { data: second } = await claimant();
  assert.equal(second.spec.inputId, value.inputId);
  assert.notEqual(second.attemptId, first.attemptId);
  const applied = await report(second, { outcome: 'SUCCEEDED', result: { kind: 'chat' } });
  assert.equal(applied.status, 200, JSON.stringify(applied.data));
  const input = await f.api('/inputs/' + value.inputId);
  assert.equal(input.data.status, 'BOUND');
  const found = await f.api('/scopes/' + input.data.boundScopeId);
  assert.equal(found.data.timeline.find(item => item.kind === 'input').summary, value.text);
  const cancelled = await f.command('device.revoke', {}, { targetId: deviceId });
  assert.equal(cancelled.status, 200);
  assert.equal((await claimant()).status, 401);
});

test('a restored workspace replays known commands and fences off new requests carrying the old epoch', async t => {
  const f = await fixture(t, { extensions: false });
  const oldEpoch = f.epoch();
  const input = text => ({ inputId: randomUUID(), viewId: randomUUID(), focus: { scopeId: null, focusSeq: '0' }, target: null, refs: [], text });
  const before = input('Included in backup');
  const after = input('Only committed after backup');
  const post = (payload, epoch) => f.api('/inputs', { method: 'POST', payload, headers: { 'x-workspace-epoch': epoch } });
  const known = await post(before, oldEpoch);
  assert.equal(known.status, 202);
  const log = join(f.journalDirectory, 'events.jsonl');
  const backup = log + '.copy';
  await f.restart(() => copyFile(log, backup));
  assert.equal((await post(after, oldEpoch)).status, 202);
  await f.restart(() => copyFile(backup, log), { expectedAuthority: 'UNAVAILABLE' });
  assert.equal((await f.runtime('/health')).data.reason, 'JOURNAL_CORRUPT');
  await f.restart(async () => {
    prepareRestoredWorkspace(f.journalDirectory, f.config.workspaceId, f.config.ownerId);
  });
  assert.notEqual(f.epoch(), oldEpoch);
  assert.equal((await f.runtime('/health')).data.dispatchPaused, true);
  assert.deepEqual((await post(before, oldEpoch)).data, known.data);
  assert.equal((await post(after, oldEpoch)).data.error.code, 'RECOVERY_REQUIRED');
  assert.equal((await f.api(`/changes?after=${oldEpoch}:0`)).data.error.code, 'CURSOR_GONE');
});

test('the UTF-8 journal replays committed input, preserves a torn tail and fences out competing writers', async t => {
  const f = await fixture(t, { extensions: false });
  const second = await createHost(f.config);
  try {
    const response = await fetch(`http://127.0.0.1:${second.port}/runtime/v1/workspaces/${f.config.workspaceId}/health`,
      { headers: { authorization: `Bearer ${f.config.adminToken}` } });
    assert.equal((await response.json()).reason, 'WRITER_UNAVAILABLE');
  } finally { await second.close(); }
  const input = { inputId: randomUUID(), viewId: randomUUID(), focus: { scopeId: null, focusSeq: '0' },
    target: null, text: '跨重启的原始消息', refs: [] };
  const received = await f.api('/inputs', { method: 'POST', payload: input });
  assert.equal(received.status, 202);
  const log = join(f.journalDirectory, 'events.jsonl');
  const torn = Buffer.concat([Buffer.from('{"schemaVersion":1,"text":"'), Buffer.from([0xe6, 0xb6])]);
  await f.restart(async () => {
    await appendFile(log, torn);
    await writeFile(join(f.journalDirectory, 'snapshot.json'), 'invalid derived snapshot');
  });
  const rows = (await readFile(log, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  assert(rows.every((row, index) => row.commitSeq === String(index + 1) && row.workspaceId === f.config.workspaceId));
  assert.equal(rows.filter(row => row.changes.some(change => change.table === 'inputs' && change.row.id === input.inputId)).length, 1);
  assert(rows.some(row => row.changes.some(change => change.table === 'inputs' && change.row.text === input.text) &&
    row.changes.some(change => change.table === 'work_items' && change.row.id === input.inputId)));
  const tail = (await readdir(f.journalDirectory)).find(name => name.startsWith('events.incomplete-'));
  assert.deepEqual(await readFile(join(f.journalDirectory, tail)), torn);
  assert.deepEqual((await f.api('/inputs', { method: 'POST', payload: input })).data, received.data);
  const stream = await f.api(`/changes?after=${f.epoch()}:0`, { signal: AbortSignal.timeout(3000) });
  const reader = stream.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString(), new RegExp(input.inputId));
  await reader.cancel();

  const corrupt = '{ "complete": true }\n';
  await f.restart(() => appendFile(log, corrupt), { expectedAuthority: 'UNAVAILABLE' });
  const health = await f.runtime('/health');
  assert.equal(health.data.reason, 'JOURNAL_CORRUPT');
  assert((await readFile(log, 'utf8')).endsWith(corrupt));
  assert.equal((await f.api('/inputs', { method: 'POST', payload: { ...input, inputId: randomUUID() } })).status, 503);
});

test('the sending workspace owns tasks and input despite later navigation, with a personal fallback and visible conflict', async t => {
  const auxiliary = randomUUID();
  const f = await fixture(t, { extensions: false, extraWorkspaces: [auxiliary] });
  const { data } = await f.api('/workbench', { workspace: auxiliary });
  const workspace = { workspace: auxiliary, headers: { 'x-workspace-epoch': data.streamEpoch } };
  const request = label => ({ commandId: randomUUID(), type: 'task.create', args: { title: label, objective: label,
    constraints: [], inputRefs: [], acceptance: { criteria: [], outputs: [], reviewRequired: false } } });
  const auxiliaryTask = await f.api('/commands', { ...workspace, method: 'POST', payload: request('Auxiliary task') });
  const personalTask = await f.api('/commands', { workspace: null, method: 'POST', payload: request('Personal task') });
  assert.equal(auxiliaryTask.status, 200);
  assert.equal(personalTask.status, 200);
  const scope = (await f.api(`/tasks/${auxiliaryTask.data.targetId}/runs`, workspace)).data.task.homeScopeId;
  assert.equal((await f.api(`/tasks/${auxiliaryTask.data.targetId}/runs`)).status, 404);
  assert.equal((await f.api(`/tasks/${personalTask.data.targetId}/runs`, workspace)).status, 404);
  const input = { inputId: randomUUID(), viewId: randomUUID(), focus: { scopeId: null, focusSeq: '0' },
    target: { scopeId: scope, taskId: auxiliaryTask.data.targetId }, refs: [], text: 'Continue the existing task' };
  assert.equal((await f.api('/inputs', { ...workspace, method: 'POST', payload: input })).status, 202);
  await f.api(`/views/${input.viewId}`, { method: 'PUT', payload: { focusScopeId: null, focusSeq: '1' } });
  const owned = await eventually(() => f.api(`/inputs/${input.inputId}`, workspace),
    reply => reply.data?.status === 'BOUND', 'The explicit task remained in the sending workspace');
  assert.equal(owned.data.boundTaskId, auxiliaryTask.data.targetId);
  assert.equal((await f.api(`/inputs/${input.inputId}`)).status, 404);
  const targetDirectory = join(f.config.dataDirectory, 'workspaces', auxiliary);
  const targetLog = join(targetDirectory, 'events.jsonl');
  const targetBackup = targetLog + '.copy';
  await f.restart(() => copyFile(targetLog, targetBackup));
  const conflict = { ...input, inputId: randomUUID(), text: 'Explicit personal selection conflicts with the auxiliary task' };
  assert.equal((await f.api('/inputs', { method: 'POST', payload: conflict })).status, 202);
  const held = await f.api(`/inputs/${conflict.inputId}`);
  assert.equal(held.data.status, 'NEEDS_TARGET');
  assert.equal(held.data.targetIssue, 'SCOPE_OR_REFERENCE_UNAVAILABLE');
  assert.equal((await f.api(`/inputs/${conflict.inputId}`, workspace)).status, 404);
  const selected = await f.command('input.resolve', { workspaceId: auxiliary, scopeId: scope },
    { targetId: conflict.inputId });
  assert.equal(selected.data.status, 'ACCEPTED');
  const linked = await eventually(() => f.api(`/inputs/${conflict.inputId}`),
    reply => reply.data?.boundWorkspaceId === auxiliary, 'Explicit cross-workspace target resolved');
  assert.equal(linked.data.boundTaskId, auxiliaryTask.data.targetId);
  const timeline = (await f.api(`/scopes/${scope}`, workspace)).data.timeline;
  assert(timeline.some(item => item.contentRef?.kind === 'input' && item.contentRef.workspaceId === f.config.workspaceId &&
    item.contentRef.inputId === conflict.inputId));
  assert.equal((await f.api(`/inputs/${conflict.inputId}`, workspace)).status, 404);
  assert.equal((await f.api(`/inputs/${conflict.inputId}?include=content`)).data.text, conflict.text);
  await f.restart();
  assert.equal((await f.api(`/inputs/${input.inputId}`, workspace)).data.boundTaskId, auxiliaryTask.data.targetId);
  assert.equal((await f.api(`/inputs/${conflict.inputId}`)).data.boundWorkspaceId, auxiliary);
  await f.restart(async () => {
    await copyFile(targetBackup, targetLog);
    prepareRestoredWorkspace(targetDirectory, auxiliary, f.config.ownerId);
  });
  await eventually(() => f.api(`/scopes/${scope}`, workspace),
    reply => reply.data?.timeline?.some(item => item.contentRef?.inputId === conflict.inputId),
    'The target restored the acknowledged source reference at its new epoch');
});

test('authorization waiting preserves a single payable attempt, and conflicting evidence fences dependent dispatch', async t => {
  const f = await fixture(t, { extensions: false, limits: { leaseMs: 20_000 } });
  const registered = await f.command('device.register', { kind: 'worker', label: 'Bound external worker',
    capabilities: ['agent.plan', 'example.tool', 'connector.' + f.connectorA].map(capability => ({ capability, major: 1 })) });
  const id = registered.data.targetId;
  const paired = await f.api(`/devices/${id}/pair`, { method: 'POST', payload: { pairCode: registered.data.pairCode } });
  const post = (path, payload) => f.api(path, { method: 'POST', payload, headers: { authorization: `Bearer ${paired.data.token}` } });
  const claim = () => post(`/workers/${id}/claims`, { commandId: randomUUID() });
  const prepare = work => post(`/attempts/${work.attemptId}/prepare-operation`, {
    commandId: randomUUID(), leaseToken: work.leaseToken, connectorId: f.connectorA, actionKind: work.spec.action, params: work.spec.params,
  });
  const authorize = (work, operationId) => post(`/operations/${operationId}/dispatch`, lease(work));
  const created = await f.command('task.create', { title: 'Dependent external actions', objective: 'Test evidence guard', inputRefs: [],
    constraints: [], acceptance: { criteria: [], outputs: [], reviewRequired: false } });
  const plan = (await claim()).data;
  const steps = ['setup', 'follow'].map((key, index) => ({
    key, capability: 'example.tool', major: 1, action: 'fixture.write', connectorId: f.connectorA, resourceKey: key,
    params: { key }, dependsOn: index ? ['setup'] : [], outputKeys: [], required: true, retryLimit: 1,
  }));
  assert.equal((await post(`/attempts/${plan.attemptId}/report`, { commandId: randomUUID(), leaseToken: plan.leaseToken,
    outcome: 'SUCCEEDED', result: { steps } })).status, 200);
  const first = (await claim()).data;
  const started = (await prepare(first)).data;
  assert.equal((await authorize(first, started.operationId)).data.status, 'APPROVAL_REQUIRED');
  assert.equal((await f.command('approval.approve', { operationId: started.operationId, paramsDigest: started.paramsDigest }, {
    targetId: started.approvalId,
  })).status, 200);
  const current = (await claim()).data;
  assert.equal(current.work.stepId, first.work.stepId);
  assert.equal((await authorize(current, started.operationId)).data.permitted, true);
  const evidence = (operationId, key, outcome, effect, reconciliation) => post(`/operations/${operationId}/receipts`, {
    commandId: randomUUID(), connectorId: f.connectorA, receiptKey: key, evidenceRef: key, outcome, effect, reconciliation,
  });
  assert.equal((await evidence(started.operationId, 'first-fact', 'SUCCEEDED', 'APPLIED')).data.status, 'RESOLVED');
  const dependent = (await claim()).data;
  assert.equal(dependent.spec.params.key, 'follow');
  const follow = (await prepare(dependent)).data;
  assert.equal((await evidence(started.operationId, 'conflict', 'FAILED', 'NONE')).data.status, 'RECONCILE');
  assert.equal((await authorize(dependent, follow.operationId)).data.status, 'DEPENDENCY_UNCONFIRMED');
  await new Promise(resolve => setTimeout(resolve, 750));
  const review = (await claim()).data;
  assert.equal(review.purpose, 'RECONCILE');
  assert.equal(review.existingOperation.operationId, started.operationId);
  assert.equal((await evidence(started.operationId, 'verified', 'SUCCEEDED', 'APPLIED', {
    attemptId: review.attemptId, leaseToken: review.leaseToken,
  })).data.status, 'RESOLVED');
  assert.equal((await claim()).data.work.stepId, dependent.work.stepId);
  assert.equal((await evidence(started.operationId, 'new-conflict', 'FAILED', 'NONE')).data.status, 'RECONCILE');
  await new Promise(resolve => setTimeout(resolve, 550));
  const finalReview = (await claim()).data;
  assert.equal(finalReview.purpose, 'RECONCILE');
  assert.equal((await evidence(started.operationId, 'failed-verification', 'FAILED', 'NONE', {
    attemptId: finalReview.attemptId, leaseToken: finalReview.leaseToken,
  })).data.status, 'RESOLVED');
  assert.equal((await claim()).status, 204);
  const runs = await f.api(`/tasks/${created.data.targetId}/runs`);
  const task = runs.data.task;
  assert.equal(task.status, 'FAILED');
  const stale = await f.api('/inputs', { method: 'POST', payload: { inputId: randomUUID(), viewId: randomUUID(),
    focus: { scopeId: null, focusSeq: '0' }, target: { scopeId: task.homeScopeId, expectedVersion: '0' }, text: 'Stale target', refs: [] } });
  assert.equal(stale.status, 202);
  await new Promise(resolve => setTimeout(resolve, 330));
  assert.equal((await f.api('/inputs/' + stale.data.inputId)).data.status, 'NEEDS_TARGET');
});

test('a published work checkpoint resumes through the same execution after a host restart', async t => {
  const f = await fixture(t, { extensions: false });
  const registration = await f.command('device.register', { kind: 'worker', label: 'Checkpoint device',
    capabilities: [{ capability: 'agent.plan', major: 1 }, { capability: 'example.compute', major: 1 }] });
  assert.equal(registration.status, 200);
  const id = registration.data.targetId;
  const paired = await f.api(`/devices/${id}/pair`, {
    method: 'POST', payload: { pairCode: registration.data.pairCode },
  });
  const http = (path, options) => f.api(path, { ...options, headers: { authorization: `Bearer ${paired.data.token}` } });
  const post = (path, payload) => http(path, { method: 'POST', payload });
  const claim = () => post(`/workers/${id}/claims`, { commandId: randomUUID() });
  const report = (work, outcome, extra) => post(`/attempts/${work.attemptId}/report`, {
    commandId: randomUUID(), leaseToken: work.leaseToken, outcome, ...extra,
  });
  const created = await f.command('task.create', { title: 'Bounded computation', objective: 'Prove checkpoint restoration',
    inputRefs: [], constraints: [], acceptance: { criteria: [], outputs: [{ key: 'result', kind: 'artifact', required: true }], reviewRequired: false } });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const planner = await claim();
  assert.equal(planner.data.spec.kind, 'PLAN');
  const planned = await report(planner.data, 'SUCCEEDED', { result: { steps: [{
    key: 'compute', capability: 'example.compute', major: 1, action: 'compute', retryLimit: 3,
    dependsOn: [], outputKeys: ['result'], required: true,
  }] } });
  assert.equal(planned.status, 200, JSON.stringify(planned.data));
  const work = (await claim()).data;
  assert.equal(work.spec.action, 'compute');
  const data = Buffer.from('confirmed checkpoint');
  const sha256 = createHash('sha256').update(data).digest('hex');
  const upload = await post('/uploads', { commandId: randomUUID(), size: data.length, sha256, mime: 'application/octet-stream' });
  assert.equal(upload.status, 200, JSON.stringify(upload.data));
  const path = '/uploads/' + upload.data.uploadId;
  assert.equal((await http(path + '/content', { method: 'PUT', binary: Buffer.alloc(data.length) })).data.error.code, 'STATE_CONFLICT');
  assert.equal((await http(path + '/content', { method: 'PUT', binary: data })).status, 204);
  const published = await post(path + '/publish', { commandId: randomUUID(), title: 'Checkpoint' });
  assert.equal(published.status, 200, JSON.stringify(published.data));
  const versionId = published.data.versionId;
  const checkpointed = await report(work, 'CHECKPOINT', { checkpointVersionId: versionId,
    wait: { reason: 'TIMER', wakeAt: new Date().toISOString() } });
  assert.equal(checkpointed.data.status, 'WAITING', JSON.stringify(checkpointed.data));
  await f.restart();
  await new Promise(resolve => setTimeout(resolve, 280));
  const resumed = (await claim()).data;
  assert.equal(resumed.work.runId, work.work.runId);
  assert.equal(resumed.work.stepId, work.work.stepId);
  assert.equal(resumed.checkpointVersionId, versionId);
  assert.notEqual(resumed.attemptId, work.attemptId);
  assert.deepEqual((await http(`/artifact-versions/${versionId}/content`, {})).data, data);
  assert.equal((await report(resumed, 'SUCCEEDED', { outputVersionIds: [versionId] })).data.status, 'SUCCEEDED');
  const runs = await f.api('/tasks/' + created.data.targetId + '/runs');
  assert.equal(runs.data.task.status, 'COMPLETED');
});

test('durable intake remains responsive with three streams, four active steps and repeated source reports', async t => {
  const f = await fixture(t, { extensions: false, limits: { leaseMs: 20_000 } });
  async function worker(label) {
    const registration = await f.command('device.register', { kind: 'worker', label,
      capabilities: [{ capability: 'agent.plan', major: 1 }, { capability: 'example.compute', major: 1 }] });
    const id = registration.data.targetId;
    const paired = await f.api(`/devices/${id}/pair`, {
      method: 'POST', payload: { pairCode: registration.data.pairCode },
    });
    const post = (path, payload) => f.api(path, { method: 'POST', payload, headers: { authorization: `Bearer ${paired.data.token}` } });
    return {
      claim: () => post(`/workers/${id}/claims`, { commandId: randomUUID() }),
      report: (work, result) => post(`/attempts/${work.attemptId}/report`,
        { commandId: randomUUID(), leaseToken: work.leaseToken, outcome: 'SUCCEEDED', result }),
    };
  }
  const [a, b] = await Promise.all([worker('Worker A'), worker('Worker B')]);
  const created = await f.command('task.create', { title: 'Load fixture', objective: 'Run independent work', inputRefs: [], constraints: [],
    acceptance: { criteria: [], outputs: [], reviewRequired: false } });
  assert.equal(created.status, 200);
  const plan = (await a.claim()).data;
  const planned = await a.report(plan, { steps: Array.from({ length: 4 }, (_, index) => ({
    key: `step-${index}`, capability: 'example.compute', major: 1, action: 'compute',
    dependsOn: [], outputKeys: [], required: true, retryLimit: 2,
  })) });
  assert.equal(planned.status, 200, JSON.stringify(planned.data));
  const claims = await Promise.all([a.claim(), a.claim(), b.claim(), b.claim()]);
  assert.equal(new Set(claims.map(item => item.data.work.stepId)).size, 4);
  const { data: view } = await f.api('/workbench');
  const streaming = new AbortController();
  t.after(() => streaming.abort());
  const streams = await Promise.all(Array.from({ length: 3 }, () => f.api(
    `/changes?after=${view.streamEpoch}:${view.asOfSeq}`, { signal: streaming.signal })));
  assert(streams.every(stream => stream.status === 200));
  const readers = streams.map(stream => stream.body.getReader());
  const raw = [
    { kind: 'observations', observations: [{ sourceKey: 'repeated-event', occurredAt: new Date().toISOString(), payloadRef: 'fixture/events/1' }] },
    { kind: 'receipt', receiptKey: 'repeated-unknown-receipt', evidenceRef: 'fixture/receipt/1', effect: 'UNKNOWN' },
  ];
  const duplicates = raw.flatMap(payload => {
    const signature = 'sha256=' + createHmac('sha256', f.receiptToken).update(f.connectorA + '\n').update(JSON.stringify(payload)).digest('hex');
    return Array.from({ length: 6 }, () => f.api(`/connectors/${f.connectorA}/ingress`,
      { method: 'POST', payload, headers: { 'x-personal-agent-signature': signature } }));
  });
  const wrongRoute = 'sha256=' + createHmac('sha256', f.receiptToken).update(f.connectorA + '\n').update(JSON.stringify(raw[0])).digest('hex');
  assert.equal((await f.api(`/connectors/${f.connectorB}/ingress`, { method: 'POST', payload: raw[0],
    headers: { 'x-personal-agent-signature': wrongRoute } })).status, 401);
  const elapsed = [];
  await Promise.all([...duplicates, ...Array.from({ length: 24 }, async () => {
    const start = performance.now();
    const response = await f.api('/inputs', { method: 'POST', payload: { inputId: randomUUID(), viewId: randomUUID(),
      focus: { scopeId: null, focusSeq: '0' }, target: null, refs: [], text: 'Concurrent input' } });
    elapsed.push(performance.now() - start);
    assert.equal(response.status, 202);
  })]);
  const p95 = elapsed.sort((left, right) => left - right)[Math.ceil(elapsed.length * 0.95) - 1];
  t.diagnostic(`local HTTP durable intake P95: ${p95.toFixed(1)} ms (24 requests)`);
  assert(p95 <= 300, `P95 ${p95.toFixed(1)} ms exceeded the 300 ms intake budget`);
  for (const reader of readers) {
    assert.match(Buffer.from((await reader.read()).value).toString(), /event: change/);
    await reader.cancel();
  }
  assert.equal((await f.api('/collections/events')).data.items.length, 1);
  assert.equal((await f.runtime('/execution-status')).data.unattachedReceipts, 1);
});
