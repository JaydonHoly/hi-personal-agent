import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareRestoredWorkspace } from '../../packages/host/dist/index.js';
import { createClient, mergePageItems } from '../../packages/client-sdk/dist/index.js';
import { createHttpTransport } from '../../packages/client-sdk/dist/http.js';
import { eventually, fixture, lease } from '../fixtures/host.mjs';

const blank = { scopeId: null, focusSeq: '0' };
const message = text => ({ inputId: randomUUID(), text, refs: [] });
const scopeFor = f => ({ principalKey: f.config.ownerId, authorizationGeneration: '1',
  workspaceId: f.config.workspaceId, viewId: randomUUID() });
const gate = () => Promise.withResolvers();

function clientTransport(f, intercept = (url, init, next) => next()) {
  return createHttpTransport({
    baseUrl: f.baseUrl(), headers: () => ({ cookie: `pa_session=${f.config.sessionToken}`, origin: f.config.origin,
      'x-csrf-token': f.config.csrfToken }),
    fetch: (url, init) => {
      const target = new URL(url.pathname + url.search, f.baseUrl());
      return intercept(target, init, () => fetch(target, init));
    },
  });
}

async function task(f, title) {
  const created = await f.command('task.create', { title, objective: title, inputRefs: [], constraints: [],
    acceptance: { criteria: [], outputs: [], reviewRequired: false } });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const { data } = await f.api(`/tasks/${created.data.targetId}/runs`);
  return data.task;
}

function record(client) {
  const notices = [];
  client.subscribe(notice => notices.push(notice));
  return notices;
}
const live = notices => eventually(() => notices, list => list.some(notice => notice.kind === 'connection' && notice.state === 'LIVE'), 'SDK is live');
const inputState = (notices, input, state) => eventually(() =>
  notices.find(notice => notice.kind === 'submission' && notice.request.input?.inputId === input.inputId && notice.state === state),
Boolean, `${input.inputId} is ${state}`);

test('SDK confirms a dropped Host receipt in the original scope and resumes after a dropped parsed frame', { timeout: 25_000 }, async t => {
  let client;
  t.after(() => client?.close());
  const f = await fixture(t, { extensions: process.platform === 'win32' });
  const [a, b] = await Promise.all([task(f, 'Task A'), task(f, 'Task B')]);
  const scope = scopeFor(f);
  const input = message('Input sent from A');
  const dropped = gate();
  let posts = 0;
  let cut = false;
  let parsed;
  let parsedChunk;
  const cursors = [];
  const http = clientTransport(f, async (url, init, next) => {
    if (url.pathname.endsWith('/inputs') && init.method === 'POST') {
      posts++;
      const response = await next();
      assert.equal(response.status, 202);
      const receipt = await response.json();
      dropped.resolve({ sent: JSON.parse(init.body), receipt });
      throw new Error('Response lost after commit');
    }
    return next();
  });
  const transport = { ...http, async *openChanges(scope, after, signal) {
    cursors.push(after);
    for await (const frame of http.openChanges(scope, after, signal)) {
      if (!cut && frame.kind === 'change' && frame.change.kind === 'input.changed' && frame.change.objectId === input.inputId) {
        cut = true;
        parsed = frame.cursor;
        return;
      }
      if (!parsedChunk && frame.kind === 'change' && frame.change.kind === 'turn.chunk') {
        parsedChunk = { cursor: frame.cursor, streamCount: cursors.length };
        return;
      }
      yield frame;
    }
  } };
  client = createClient({ transport });
  const notices = record(client);
  await client.open(scope, { scopeId: a.homeScopeId, focusSeq: '1' });
  await live(notices);
  const written = client.send(input);
  client.setFocus({ scopeId: b.homeScopeId, focusSeq: '2' });
  const lost = await dropped.promise;
  assert.equal(lost.sent.focus.scopeId, a.homeScopeId);
  assert.equal(await written, 'CONFIRMED');
  const confirmed = await inputState(notices, input, 'CONFIRMED');
  assert.equal(confirmed.receipt.inputId, input.inputId);
  const applied = await eventually(() => notices.flatMap(notice => notice.items ?? []).filter(item =>
    item.kind === 'input.changed' && item.objectId === input.inputId), items => items.some(item => item.data.status === 'BOUND'), 'Original input is bound through SSE');
  assert.equal(applied.filter(item => item.seq === parsed.seq).length, 1);
  assert(BigInt(cursors[1].seq) < BigInt(parsed.seq));
  assert.equal(applied.find(item => item.data.status === 'BOUND').data.boundScopeId, a.homeScopeId);
  assert.equal(await client.send(input), 'CONFIRMED');
  assert.equal(posts, 1);
  const replay = await f.api('/inputs', { method: 'POST', payload: lost.sent });
  assert.deepEqual(replay.data, lost.receipt);
  const board = await eventually(() => f.api(`/workbench?viewId=${scope.viewId}`), result =>
    result.data.focus?.focusScopeId === b.homeScopeId, 'Host kept B focused');
  assert.equal(board.data.focus.focusSeq, '2');
  const aPage = await client.query({ key: 'scope', args: { id: a.homeScopeId }, objectKey: a.homeScopeId });
  const bPage = await client.query({ key: 'scope', args: { id: b.homeScopeId }, objectKey: b.homeScopeId });
  assert.equal(aPage.value.value.timeline.filter(item => item.recordId === input.inputId).length, 1);
  assert(!bPage.value.value.timeline.some(item => item.recordId === input.inputId));

  await t.test('repairs committed Host reply fragments and invalidates a full page', { skip: process.platform !== 'win32' }, async () => {
    await f.activate('fixture.agent');
    const { data: view } = await f.api('/views/' + randomUUID(), { method: 'PUT', payload: { focusScopeId: a.homeScopeId, focusSeq: '1' } });
    assert.equal(view.focusScopeId, a.homeScopeId);
    const action = (port, method, payload) => f.action('fixture.agent', port, method, payload);
    const reply = await eventually(() => action('work', 'claim', randomUUID()),
      item => item?.work.kind === 'REPLY', 'Agent claimed the original reply');
    assert.equal(reply.work.scopeId, a.homeScopeId);
    const chunks = { key: 'turn.chunks', args: { id: reply.work.turnId }, limit: 1 };
    const append = (chunkSeq, text) => action('turn', 'chunk', { ...lease(reply), chunkSeq, text });
    assert.deepEqual(await append('1', '原回合正文'), { chunkSeq: '1' });
    const body = await eventually(() => notices.flatMap(notice => notice.items ?? [])
      .filter(change => change.kind === 'turn.chunk' && change.objectId === reply.work.turnId),
    items => items.length === 1, 'Body replayed after the decoded frame was dropped');
    assert.equal(body[0].data.text, '原回合正文');
    assert(BigInt(cursors[parsedChunk.streamCount].seq) < BigInt(parsedChunk.cursor.seq));
    assert.equal((await client.query(chunks)).value.value.items[0].text, '原回合正文');
    assert.deepEqual(await append('2', '续段'), { chunkSeq: '2' });
    await eventually(() => notices.find(notice => notice.kind === 'invalidated' && notice.objectKey === reply.work.turnId
      && notice.query?.key === 'turn.chunks'), Boolean, 'Full chunk page invalidated by object identity from args.id');
    const head = await client.query(chunks);
    const older = await client.query({ ...chunks, cursor: head.value.nextCursor });
    assert.deepEqual(mergePageItems([head.value.value.items, older.value.value.items], item => item.chunkSeq).map(item => item.text), ['续段', '原回合正文']);
  });
});

test('Host 410 rebuilds the projection and leaves an unknown old-epoch input for review', { timeout: 25_000 }, async t => {
  let client;
  const switching = gate();
  const verifying = gate();
  const bootstrap = gate();
  t.after(() => { client?.close(); switching.resolve(); verifying.resolve(); bootstrap.resolve(); });
  const f = await fixture(t, { extensions: false });
  const oldEpoch = f.epoch();
  const journal = join(f.journalDirectory, 'events.jsonl');
  const backup = journal + '.copy';
  await f.restart(() => copyFile(journal, backup));
  const input = message('Only committed after the backup');
  const posted = gate();
  let postAttempts = 0;
  let resets = 0;
  const http = clientTransport(f, async (url, init, next) => {
    if (url.pathname.endsWith('/inputs') && init.method === 'POST') {
      postAttempts++;
      const response = await next();
      assert.equal(response.status, 202);
      await response.body.cancel();
      posted.resolve();
      throw new Error('Lost Host response');
    }
    return next();
  });
  let holdChanges = true;
  const transport = { ...http,
    workbench: async (...args) => { if (!holdChanges) await bootstrap.promise; return http.workbench(...args); },
    inputStatus: async (...args) => { await verifying.promise; return http.inputStatus(...args); },
    async *openChanges(scope, after, signal) {
      if (holdChanges) {
        yield { kind: 'opened' };
        await switching.promise;
        return;
      }
      for await (const frame of http.openChanges(scope, after, signal)) {
        if (frame.kind === 'reset-required') resets++;
        yield frame;
      }
    },
  };
  const pending = new Map();
  const store = {
    async load() { return [...pending.values()]; },
    async put(entry) { pending.set(entry.input?.inputId ?? entry.command.commandId, entry); },
    async remove(entry) { pending.delete(entry.input?.inputId ?? entry.command.commandId); },
  };
  const scope = scopeFor(f);
  client = createClient({ transport, pendingStore: store, limits: { retries: 5 } });
  const notices = record(client);
  await client.open(scope, blank);
  await live(notices);
  const result = client.send(input);
  await posted.promise;
  await f.restart(async () => {
    await copyFile(backup, journal);
    prepareRestoredWorkspace(f.journalDirectory, f.config.workspaceId, f.config.ownerId);
  });
  assert.notEqual(f.epoch(), oldEpoch);
  holdChanges = false;
  switching.resolve();
  await eventually(() => notices.some(notice => notice.kind === 'invalidated' && notice.code === 'RESET_REQUIRED'),
    Boolean, 'Host 410 invalidated the original snapshot');
  const duringRecovery = message('Submitted while the old view was rebuilding');
  assert.equal(await client.send(duringRecovery), 'QUEUED');
  assert.equal(pending.get(duringRecovery.inputId).streamEpoch, oldEpoch);
  bootstrap.resolve();
  await eventually(() => notices.find(notice => notice.kind === 'workbench' && notice.snapshot.streamEpoch === f.epoch()),
    Boolean, 'New Host epoch is restored');
  verifying.resolve();
  assert.equal(resets, 1);
  assert.equal(await result, 'NEEDS_REVIEW');
  assert.equal((await inputState(notices, input, 'NEEDS_REVIEW')).code, 'RECOVERY_REQUIRED');
  assert.equal(pending.get(input.inputId).streamEpoch, oldEpoch);
  assert.equal(await client.send(input), 'NEEDS_REVIEW');
  await inputState(notices, duringRecovery, 'NEEDS_REVIEW');
  assert.equal((await f.api(`/inputs/${input.inputId}`)).status, 404);
  assert.equal(postAttempts, 1);
});

test('three SDK clients retain send and stop capacity under real Host mixed load, reads and preview', { timeout: 25_000 }, async t => {
  const slow = gate();
  const clients = [];
  t.after(() => { slow.resolve(); for (const client of clients) client.close(); });
  const f = await fixture(t, { extensions: false, limits: { leaseMs: 30_000 } });
  async function register(label) {
    const registration = await f.command('device.register', { kind: 'worker', label,
      capabilities: [{ capability: 'agent.plan', major: 1 }, { capability: 'example.compute', major: 1 }] });
    const worker = registration.data.targetId;
    const pair = await f.api(`/devices/${worker}/pair`, { method: 'POST', payload: { pairCode: registration.data.pairCode } });
    const work = (path, payload) => f.api(path, { method: 'POST', payload, headers: { authorization: `Bearer ${pair.data.token}` } });
    return { work, claim: () => work(`/workers/${worker}/claims`, { commandId: randomUUID() }) };
  }
  const [a, b] = await Promise.all([register('SDK worker A'), register('SDK worker B')]);
  const history = await task(f, 'Long SDK history');
  const plan = (await a.claim()).data;
  assert.equal((await a.work(`/attempts/${plan.attemptId}/report`, { commandId: randomUUID(), leaseToken: plan.leaseToken,
    outcome: 'SUCCEEDED', result: { steps: Array.from({ length: 4 }, (_, i) => ({
      key: `step-${i}`, capability: 'example.compute', major: 1, action: 'compute', dependsOn: [], outputKeys: [], required: true, retryLimit: 2,
    })) } })).status, 200);
  const activeSteps = await Promise.all([a.claim(), a.claim(), b.claim(), b.claim()]);
  assert(activeSteps.every(item => item.status === 200), JSON.stringify(activeSteps));
  assert.equal(new Set(activeSteps.map(item => item.data.work.stepId)).size, 4);
  const seedView = randomUUID();
  const sendToHistory = text => f.api('/inputs', { method: 'POST', payload: { ...message(text), viewId: seedView,
    focus: { scopeId: history.homeScopeId, focusSeq: '1' }, target: null } });
  for (let i = 0; i < 38; i++) assert.equal((await sendToHistory(`History item ${i} ${'长'.repeat(450)}`)).status, 202);
  const { data: timeline } = await f.api(`/scopes/${history.homeScopeId}`);
  const turnId = timeline.timeline.find(item => item.kind === 'turn').recordId;
  const blob = Buffer.alloc(128 * 1024, 7);
  const upload = await f.api('/uploads', { method: 'POST', payload: { commandId: randomUUID(), size: blob.length,
    sha256: createHash('sha256').update(blob).digest('hex'), mime: 'application/octet-stream' } });
  assert.equal(upload.status, 200);
  const uploadPath = `/uploads/${upload.data.uploadId}`;
  assert.equal((await f.api(uploadPath + '/content', { method: 'PUT', binary: blob })).status, 204);
  const published = await f.api(uploadPath + '/publish', { method: 'POST',
    payload: { commandId: randomUUID(), title: 'SDK preview' } });
  assert.equal(published.status, 200, JSON.stringify(published.data));

  let requests = 0;
  let pageBytes = 0;
  let previewBytes = 0;
  const transport = clientTransport(f, async (url, init, next) => {
    const result = await next();
    if (url.pathname.includes('/scopes/')) {
      requests++;
      pageBytes += Buffer.byteLength(await result.clone().text());
      if (url.searchParams.get('limit') === '17') await slow.promise;
    }
    return result;
  });
  clients.push(createClient({ transport, limits: { cacheEntries: 3, cacheBytes: 96 * 1024, changeEntries: 8, batchEntries: 3 } }),
    createClient({ transport }), createClient({ transport }));
  const notices = clients.map(record);
  await Promise.all(clients.map(client => client.open(scopeFor(f), blank)));
  await Promise.all(notices.map(live));
  const historyPage = { key: 'scope', objectKey: history.homeScopeId, args: { id: history.homeScopeId }, limit: 17 };
  const slowReads = Array.from({ length: 5 }, () => clients[0].query(historyPage, { priority: 'prefetch' }));
  await eventually(() => requests, count => count === 1, 'Five subscribers share the Host prefetch');
  const preview = clients[0].download(published.data.versionId, new WritableStream({
    async write(chunk) { previewBytes += chunk.byteLength; await slow.promise; },
  }));
  await eventually(() => previewBytes, bytes => bytes > 0, 'Preview occupies a shared read slot');
  const startStop = performance.now();
  const stop = clients[0].command({ commandId: randomUUID(), type: 'turn.stop', targetId: turnId, args: {} })
    .then(result => { assert.equal(result, 'CONFIRMED'); return performance.now() - startStop; });
  const raw = [
    { kind: 'observations', observations: [{ sourceKey: 'sdk-load-event', occurredAt: new Date().toISOString(), payloadRef: 'fixture/events/sdk' }] },
    { kind: 'receipt', receiptKey: 'sdk-load-receipt', evidenceRef: 'fixture/receipt/sdk', effect: 'UNKNOWN' },
  ];
  const duplicates = raw.flatMap(payload => {
    const signature = 'sha256=' + createHmac('sha256', f.receiptToken).update(f.connectorA + '\n' + JSON.stringify(payload)).digest('hex');
    return Array.from({ length: 6 }, () => f.api(`/connectors/${f.connectorA}/ingress`,
      { method: 'POST', payload, headers: { 'x-personal-agent-signature': signature } }));
  });
  const sentIds = new Set();
  const times = [];
  await Promise.all(clients.map(async client => {
    for (let i = 0; i < 8; i++) {
      const start = performance.now();
      const input = message(`SDK load ${i}`);
      sentIds.add(input.inputId);
      assert.equal(await client.send(input), 'CONFIRMED');
      times.push(performance.now() - start);
    }
  }));
  const stopMs = await stop;
  assert.equal(clients[0].stats().activeReads, 2);
  slow.resolve();
  assert.equal((await preview).kind, 'ok');
  assert.equal(previewBytes, blob.length);
  await Promise.all(duplicates);
  const [first] = await Promise.all(slowReads);
  assert.equal(first.kind, 'ok');
  assert(first.value.nextCursor);
  const next = await clients[0].query({ ...historyPage, cursor: first.value.nextCursor, limit: 17 });
  assert.equal(next.kind, 'ok');
  const stitched = mergePageItems([first.value.value.timeline, next.value.value.timeline], item => item.seq);
  assert.equal(stitched.length, 34);
  for (const limit of [4, 5, 6, 7]) assert.equal((await clients[0].query({ ...historyPage, limit })).kind, 'ok');
  const beforeEvicted = requests;
  assert.equal((await clients[0].query({ ...historyPage, limit: 4 })).kind, 'ok');
  assert.equal(requests, beforeEvicted + 1);
  await Promise.all(notices.map(list => eventually(() => list.flatMap(notice => notice.items ?? [])
    .filter(change => change.kind === 'input.changed' && change.data.status === 'RECEIVED' && sentIds.has(change.objectId)),
  changes => new Set(changes.map(change => change.objectId)).size === sentIds.size, 'Client caught up all original input IDs').then(changes => {
    assert.equal(changes.length, sentIds.size);
  })));
  const stats = clients[0].stats();
  assert.equal(stats.peakCacheEntries, 3);
  assert(stats.peakCacheBytes <= 96 * 1024);
  assert(stats.peakBufferedChanges <= 8);
  assert.equal((await f.api('/collections/events')).data.items.length, 1);
  assert.equal((await f.runtime('/execution-status')).data.unattachedReceipts, 1);
  const latest = (await f.api(`/tasks/${history.id}/runs`)).data.task;
  const runQuery = { key: 'run.trace', args: { id: latest.currentRunId } };
  const beforePause = await clients[0].query(runQuery);
  assert.equal(beforePause.kind, 'ok');
  const pause = { commandId: randomUUID(), type: 'task.pause', targetId: latest.id, expectedVersion: latest.version,
    args: { runId: latest.currentRunId } };
  assert.equal(await clients[0].command(pause), 'CONFIRMED');
  await eventually(() => notices[0].find(notice => notice.kind === 'invalidated' && notice.query?.key === 'run.trace'
    && notice.objectKey === latest.currentRunId), Boolean, 'Host task change invalidated the run page addressed by args.id');
  const afterPause = await clients[0].query(runQuery);
  assert.notEqual(afterPause.value.value.run.mode, beforePause.value.value.run.mode);
  const p95 = times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1];
  const defaults = clients[1].stats();
  t.diagnostic(JSON.stringify({ clients: clients.length, activeSteps: activeSteps.length, intakeP95Ms: +p95.toFixed(1),
    stopReceiptMs: +stopMs.toFixed(1), pageBytes, previewBytes, peakReads: stats.peakReads,
    peakCacheBytes: stats.peakCacheBytes, peakChanges: stats.peakBufferedChanges, peakChangeBytes: stats.peakBufferedChangeBytes,
    defaultPeakChanges: defaults.peakBufferedChanges, defaultPeakChangeBytes: defaults.peakBufferedChangeBytes,
    overflows: stats.overflows, processPeakRssKiB: process.resourceUsage().maxRSS }));
  assert(p95 <= 300, `SDK receipt P95 ${p95} ms exceeded 300 ms`);
});
