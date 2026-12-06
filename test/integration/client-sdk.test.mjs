import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createClient } from '../../packages/client-sdk/dist/index.js';
import { createHttpTransport } from '../../packages/client-sdk/dist/http.js';
import { eventually } from '../fixtures/host.mjs';

const scope = { principalKey: 'principal', authorizationGeneration: '1', workspaceId: 'workspace', viewId: 'view' };
const focus = (scopeId, n) => ({ scopeId, focusSeq: String(n) });
const ok = value => ({ kind: 'ok', value });
const no = code => ({ kind: 'rejected', code });
const page = (seq, value) => ({ streamEpoch: 'epoch', asOfSeq: String(seq), value });
const read = (id, args = {}) => ({ key: 'object', args: { id, ...args }, objectKey: id });
const change = (seq, objectId, kind = 'object.changed', data = {}) => ({
  kind: 'change', cursor: { streamEpoch: 'epoch', seq: String(seq) },
  change: { seq: String(seq), objectId, kind, data },
});
const unknown = { kind: 'unknown' };
const gate = () => Promise.withResolvers();
const wait = (read, description) => eventually(read, Boolean, description, 5000);

function port(overrides = {}) {
  return {
    workbench: async () => ok(page(0, {})),
    query: async () => ok(page(0, {})),
    submitInput: async () => unknown,
    inputStatus: async () => no('NOT_FOUND'),
    command: async () => unknown,
    reportFocus: async (_, focus) => ok(focus),
    async *openChanges(_, __, signal) {
      yield { kind: 'opened' };
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
    ...overrides,
  };
}

function observe(t, client) {
  t.after(client.close);
  const notices = [];
  client.subscribe(notice => notices.push(notice));
  return notices;
}

function journal() {
  const frames = [];
  const cursors = [];
  return {
    frames, cursors,
    async *openChanges(_, after, signal) {
      cursors.push(after.seq);
      yield { kind: 'opened' };
      let index = 0;
      while (!signal.aborted) {
        for (; index < frames.length && !signal.aborted; index++) {
          const frame = frames[index];
          if (BigInt(frame.cursor.seq) > BigInt(after.seq)) yield frame;
        }
        await sleep(5, undefined, { signal }).catch(() => undefined);
      }
    },
  };
}

test('plugin sessions close late mounts, revoke bridges, bind scope and expose fallback', async t => {
  const history = journal();
  let asOfSeq = 0;
  const queries = [];
  const writes = [];
  const transport = port({
    ...history,
    workbench: async () => ok(page(asOfSeq, {})),
    query: async (_, request) => { queries.push(request); return ok(page(asOfSeq, { authorized: request.args.id })); },
    command: async request => { writes.push(request); return ok({ commandId: request.command.commandId, status: 'APPLIED' }); },
  });
  const client = createClient({ transport, focusQuery: () => undefined });
  const notices = observe(t, client);
  const a = focus('A', 1);
  const b = focus('B', 2);
  const c = focus('C', 3);
  await client.open(scope, a);
  const mountScope = view => ({ client: scope, focus: view, slot: 'details', object: { kind: 'task', id: view.scopeId }, objectVersion: '2' });
  const ui = {
    async resolve(request) { return ok([{ id: `plugin-${request.object.id}`, revision: '3', slot: request.slot, mode: 'isolated',
      contentRef: 'granted-bundle', queries: ['object'], commands: ['task.rename', 'input.link'] }]); },
  };
  const begun = gate();
  const returnA = gate();
  let disposedA = 0;
  let disposedB = 0;
  let bridgeA;
  let bridgeB;
  const mountingA = client.mount(mountScope(a), ui, { async mount(contribution, bridge, signal) {
    assert.equal(contribution.id, 'plugin-A');
    bridgeA = bridge;
    begun.resolve(signal);
    await returnA.promise;
    return () => { disposedA++; };
  } });
  const signalA = await begun.promise;
  client.setFocus(b);
  assert(signalA.aborted);
  assert.deepEqual(await mountingA, { kind: 'fallback', code: 'STALE_MOUNT' });
  assert.equal(await bridgeA.command({ type: 'task.rename', args: { title: 'late' } }), 'REJECTED');
  returnA.resolve();
  await wait(() => disposedA === 1, 'Late renderer cleanup ran exactly once');

  const mountedB = await client.mount(mountScope(b), ui, { async mount(contribution, bridge) {
    assert.equal(contribution.id, 'plugin-B');
    bridgeB = bridge;
    return () => { disposedB++; };
  } });
  assert.equal(mountedB.kind, 'mounted');
  assert.deepEqual(await bridgeB.query({ key: 'object', args: { id: 'A' } }), no('FORBIDDEN'));
  const allowed = await bridgeB.query({ key: 'object', args: {} });
  assert.deepEqual(allowed.value.value, { authorized: 'B' });
  assert.equal(queries[0].args.id, 'B');
  assert.equal(await bridgeB.command({ type: 'input.link', args: { scopeId: 'A' } }), 'REJECTED');
  assert.equal(await bridgeB.command({ type: 'task.rename', args: { title: 'Granted', targetId: 'A' } }), 'CONFIRMED');
  assert.equal(writes[0].command.targetId, 'B');
  assert.equal(writes[0].command.expectedVersion, '2');
  assert.deepEqual(writes[0].command.args, { title: 'Granted' });
  asOfSeq = 1;
  history.frames.push(change(1, 'grant', 'access.changed', { status: 'REVOKED' }));
  await wait(() => disposedB === 1 && notices.filter(notice => notice.kind === 'workbench').length === 2, 'Revocation released renderer and restored state');
  assert.deepEqual(await bridgeB.query({ key: 'object', args: {} }), no('STALE_MOUNT'));
  mountedB.dispose();
  assert.equal(disposedB, 1);

  client.setFocus(c);
  const failed = await client.mount(mountScope(c), ui, { async mount() { throw Error('fixture cannot load'); } });
  assert.deepEqual(failed, { kind: 'fallback', code: 'RENDERER_UNAVAILABLE' });
  assert.equal((await client.query(read('C'))).kind, 'ok');
  let disposedC = 0;
  const mountedC = await client.mount(mountScope(c), ui, { async mount() { return () => { disposedC++; }; } });
  assert.equal(mountedC.kind, 'mounted');
  history.frames.push(change(2, scope.workspaceId, 'access.changed', { kind: 'extension-contributions', extensionId: 'fixture.plugin' }));
  await wait(() => disposedC === 1, 'Host contribution directory change released the current renderer');
  history.frames.push(change(3, 'principal', 'access.changed', { principalKey: scope.principalKey, authorizationGeneration: '2' }));
  await wait(() => notices.some(notice => notice.kind === 'sync-error' && notice.code === 'AUTHORIZATION_CHANGED'), 'Authorization change pauses old generation');
  assert.equal((await client.query(read('C'))).kind, 'unavailable');
  asOfSeq = 3;
  await client.restore();
  await client.open({ ...scope, viewId: 'another-view' }, c);
  assert.equal((await client.query(read('C'))).kind, 'unavailable');
  assert.equal(notices.filter(notice => notice.kind === 'workbench').length, 2);
  await client.open({ ...scope, authorizationGeneration: '2' }, c);
  assert.equal((await client.query(read('C'))).kind, 'ok');
});

test('overflow resumes from applied progress and snapshot coverage stays local to the page', async t => {
  const history = journal();
  const blocked = gate();
  const began = gate();
  let reads = 0;
  let boardReads = 0;
  const transport = port({
    workbench: async () => ok(page(boardReads++ === 0 ? 0 : 19, {})),
    query: async (_, request) => {
      reads++;
      if (request.args.id === 'A' && reads === 1) { began.resolve(); return blocked.promise; }
      return ok(page(19, { id: request.args.id, text: request.args.id === 'A' ? 'A4' : 'B19' }));
    },
    mergeQuery: (_, snapshot, changes) => ({ ...snapshot, asOfSeq: changes.at(-1).seq,
      value: { ...snapshot.value, text: changes.at(-1).data.text } }),
    async *openChanges(scope, after, signal) {
      for await (const frame of history.openChanges(scope, after, signal)) {
        if (frame.cursor?.seq === '19' && boardReads === 1) {
          yield frame;
          await sleep(45, undefined, { signal }).catch(() => undefined);
          if (!signal.aborted) yield { kind: 'reset-required' };
          return;
        }
        yield frame;
      }
    },
  });
  const client = createClient({ transport, limits: { changeEntries: 4, changeBytes: 1500, batchEntries: 1 },
    focusQuery: () => undefined });
  const notices = observe(t, client);
  const slowConsumer = new Int32Array(new SharedArrayBuffer(4));
  client.subscribe(notice => { if (notice.kind === 'changes') Atomics.wait(slowConsumer, 0, 0, 2); });
  await client.open(scope, focus('A', 1));
  const pending = client.query(read('A'));
  await began.promise;
  history.frames.push(change(1, 'A', 'turn.chunk', { text: 'A1' }), change(2, 'B', 'turn.chunk', { text: 'B2' }));
  await wait(() => notices.some(notice => notice.appliedThrough?.seq === '2'), 'Both objects were applied');
  blocked.resolve(ok(page(0, { id: 'A', text: '' })));
  const covered = await pending;
  assert.equal(covered.value.asOfSeq, '1');
  assert.equal(covered.value.value.text, 'A1');
  for (let i = 3; i < 20; i++) history.frames.push(change(i, 'B', 'turn.chunk', { text: `B${i}` }));
  await wait(() => notices.some(notice => notice.kind === 'workbench' && notice.snapshot.asOfSeq === '19'), 'reset-required rebuilt the snapshot');
  const applied = notices.flatMap(notice => notice.items ?? []);
  assert.deepEqual(applied.map(item => Number(item.seq)), Array.from({ length: 19 }, (_, i) => i + 1));
  assert(history.cursors.slice(1).every(cursor => applied.some(item => item.seq === cursor)));
  const stats = client.stats();
  assert(stats.overflows > 0);
  assert.equal(stats.peakBufferedChanges, 4);
  assert(stats.peakBufferedChangeBytes <= 1500);
  assert.equal((await client.query(read('B'))).value.value.text, 'B19');
  t.diagnostic(JSON.stringify({ overflows: stats.overflows, reconnects: stats.reconnects, peakChanges: stats.peakBufferedChanges,
    peakChangeBytes: stats.peakBufferedChangeBytes, applied: applied.length }));
});

test('reads share work until the last waiter leaves and enforce file, queue and cache budgets', async t => {
  const release = gate();
  let calls = 0;
  let canceled = 0;
  const transport = port({ query: async (_, request, signal) => {
    calls++;
    if (request.key === 'slow') {
      await Promise.race([release.promise, new Promise(resolve => signal.addEventListener('abort', () => {
        canceled++;
        resolve();
      }, { once: true }))]);
    }
    return ok(page(0, { text: '值'.repeat(request.args.bytes ?? 20) }));
  } });
  const client = createClient({ transport, limits: { queuedReads: 2, cacheEntries: 2, cacheBytes: 800 } });
  observe(t, client);
  await client.open(scope, focus(null, 0));
  const a = new AbortController();
  const b = new AbortController();
  const slow = id => ({ ...read(id), key: 'slow' });
  const one = client.query(slow('A'), { signal: a.signal, priority: 'prefetch' });
  const two = client.query(slow('A'), { signal: b.signal });
  const other = client.query(slow('Y'));
  const replaced = client.query(slow('B'), { priority: 'prefetch' });
  const later = client.query(read('C'));
  const newest = client.query(read('D'));
  assert.equal((await replaced).kind, 'unavailable');
  assert.equal((await client.query(read('E'), { priority: 'prefetch' })).kind, 'unavailable');
  a.abort();
  assert.deepEqual(await one, no('ABORTED'));
  assert.equal(canceled, 0);
  b.abort();
  assert.deepEqual(await two, no('ABORTED'));
  assert.equal(canceled, 1);
  release.resolve();
  assert((await Promise.all([other, later, newest])).every(result => result.kind === 'ok'));
  assert.equal(client.stats().peakQueuedReads, 2);
  for (const id of ['F', 'G', 'H']) assert.equal((await client.query(read(id))).kind, 'ok');
  let before = calls;
  await client.query(read('H'));
  assert.equal(calls, before);
  await client.query(read('F'));
  assert.equal(calls, ++before);
  for (let index = 0; index < 2; index++) assert.equal((await client.query(read('I', { bytes: 500 }))).kind, 'ok');
  assert.equal(calls, before + 2);
  assert(client.stats().cacheBytes <= 800);
});

test('offline pending records bind once and ambiguous commands verify on their original identity', async t => {
  const online = gate();
  const submit = gate();
  let commandSent = 0;
  const writes = [];
  const pending = new Map();
  const store = {
    async load() { return [...pending.values()]; },
    async put(request) { pending.set(request.input?.inputId ?? request.command.commandId, request); },
    async remove(request) { pending.delete(request.input?.inputId ?? request.command.commandId); },
  };
  const transport = port({
    async workbench() { await online.promise; return ok(page('9007199254741000', {})); },
    async submitInput(request) {
      writes.push(request);
      await submit.promise;
      return ok({ inputId: request.input.inputId, status: 'RECEIVED', receivedSeq: '9007199254741001' });
    },
    async command(request) {
      writes.push(request);
      if (writes.filter(item => item.command?.commandId === request.command.commandId).length === 1) {
        commandSent = performance.now();
        return { kind: 'unknown', retryAfterMs: 200 };
      }
      return ok({ commandId: request.command.commandId, status: 'APPLIED' });
    },
  });
  const client = createClient({ transport, pendingStore: store, focusQuery: () => undefined, limits: { pendingEntries: 2 } });
  const notices = observe(t, client);
  t.after(submit.resolve);
  const opening = client.open(scope, focus('A', '9007199254740993'));
  const input = { inputId: 'original', text: 'Original', refs: [] };
  const queued = client.send(input);
  input.text = 'Mutated draft';
  client.setFocus(focus('B', '9007199254740994'));
  assert.equal(await queued, 'QUEUED');
  assert.equal(pending.get('original').streamEpoch, undefined);
  assert.equal(await client.send({ ...input, inputId: 'another' }), 'REJECTED');
  assert(notices.some(item => item.code === 'PENDING_CAPACITY'));
  online.resolve();
  await opening;
  await wait(() => writes.length === 1, 'Queued input occupies the ordinary slot');
  assert.equal(writes[0].streamEpoch, 'epoch');
  assert.equal(writes[0].focus.scopeId, 'A');
  assert.equal(writes[0].input.text, 'Original');
  const command = { commandId: 'command', type: 'turn.stop', targetId: 'turn', args: {} };
  assert.equal(await client.command(command), 'CONFIRMED');
  assert(performance.now() - commandSent >= 180, 'Ambiguous command verification honors the server wait');
  assert.deepEqual(writes[1], writes[2]);
  assert.equal(notices.find(item => item.request?.input?.inputId === 'original' && item.state === 'CONFIRMED'), undefined);
  submit.resolve();
  await wait(() => notices.some(item => item.request?.input?.inputId === 'original' && item.state === 'CONFIRMED'), 'Queued input confirms');
});

test('reset recovery rechecks exhausted input receipts and drops invalid pages with no retry budget', { timeout: 8000 }, async t => {
  const reset = gate();
  let board = 0;
  let wrote = 0;
  let checked = 0;
  const transport = port({
    workbench: async () => ok(page(board++ === 0 ? 0 : 20, {})),
    submitInput: async () => { wrote++; return unknown; },
    inputStatus: async () => {
      checked++;
      return board > 1 ? ok({ inputId: 'input', status: 'BOUND', receivedSeq: '2', boundScopeId: 'A' }) : { kind: 'unavailable' };
    },
    async *openChanges(_, after, signal) {
      yield { kind: 'opened' };
      if (after.seq === '0') { await reset.promise; yield { kind: 'reset-required' }; }
      else if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
  });
  const client = createClient({ transport, limits: { retries: 1 } });
  const notices = observe(t, client);
  const noRetries = createClient({ transport: { ...transport, workbench: async () => ok(page(0, {})) }, limits: { retries: 0 } });
  const noRetriesNotices = observe(t, noRetries);
  await Promise.all([client.open(scope, focus(null, 0)), noRetries.open(scope, focus(null, 0))]);
  assert.equal((await noRetries.query(read('A'))).kind, 'ok');
  assert.equal(await client.send({ inputId: 'input', text: 'lost receipt', refs: [] }), 'VERIFYING');
  reset.resolve();
  await wait(() => notices.find(notice => notice.receipt?.inputId === 'input' && notice.receipt.status === 'BOUND'),
    'Recovery confirmed the durable input via status');
  assert.equal(wrote, 1);
  assert.equal(checked, 2);
  await wait(() => noRetriesNotices.some(notice => notice.kind === 'sync-error' && notice.code === 'RETRY_BUDGET'),
    'Reset with no retry budget paused the connection');
  assert.equal(noRetries.stats().cacheEntries, 0);
  assert.equal((await noRetries.query(read('A'))).kind, 'unavailable');
});

test('in-flight submission recovery waits for the next snapshot and rechecks a late status failure', { timeout: 8000 }, async t => {
  const reset = gate();
  const bootstrap = gate();
  const statusPending = gate();
  const finalStatus = gate();
  let boards = 0;
  let posts = 0;
  const statusIds = [];
  const writes = [];
  const transport = port({
    workbench: async () => ok(page(boards++ === 0 ? 0 : await bootstrap.promise, {})),
    submitInput: async () => { posts++; return unknown; },
    inputStatus: async (_, inputId) => {
      statusIds.push(inputId);
      if (statusIds.length === 1) { statusPending.resolve(); return finalStatus.promise; }
      return ok({ inputId: 'receipt', status: 'BOUND', receivedSeq: '1', boundScopeId: 'original' });
    },
    command: async request => {
      writes.push(request);
      if (writes.length === 1) return { kind: 'unknown' };
      return ok({ commandId: request.command.commandId, status: 'APPLIED' });
    },
    async *openChanges(_, after, signal) {
      yield { kind: 'opened' };
      if (after.seq === '0') { await reset.promise; yield { kind: 'reset-required' }; }
      else if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
  });
  const client = createClient({ transport, limits: { retries: 1 } });
  const notices = observe(t, client);
  t.after(() => { bootstrap.resolve(20); finalStatus.resolve(no('NOT_FOUND')); });
  client.subscribe(notice => {
    if (notice.request?.command?.commandId === 'stop' && notice.state === 'VERIFYING') reset.resolve();
  });
  await client.open(scope, focus(null, 0));
  const input = client.send({ inputId: 'receipt', text: 'Already committed', refs: [] });
  await statusPending.promise;
  const command = client.command({ commandId: 'stop', type: 'turn.stop', targetId: 'original', args: {} });
  await wait(() => boards === 2, 'Replacement workbench request is in flight');
  await sleep(125);
  assert.equal(writes.length, 1);
  bootstrap.resolve(20);
  await wait(() => notices.some(notice => notice.snapshot?.asOfSeq === '20'), 'New workspace snapshot arrived');
  finalStatus.resolve(no('NOT_FOUND'));
  await input;
  await wait(() => notices.some(notice => notice.receipt?.inputId === 'receipt' && notice.receipt.status === 'BOUND'),
    'The in-flight status failure scheduled the recovered receipt check');
  assert.deepEqual(statusIds, ['receipt', 'receipt']);
  assert.equal(posts, 1);
  assert.equal(await command, 'CONFIRMED');
  assert.deepEqual(writes, [writes[0], writes[0]]);
});

test('oversized changes recover via the focused page and focus retry preserves the latest sequence', { timeout: 8000 }, async t => {
  const frames = journal();
  let board = 0;
  let seq = 0;
  const focusReports = [];
  const transport = port({
    ...frames,
    workbench: async () => { board++; return ok(page(seq, {})); },
    query: async () => ok(page(seq, { text: seq > 0 ? 'long'.repeat(256) : '' })),
    reportFocus: async (_, value) => {
      focusReports.push(value);
      return focusReports.length === 1 ? { kind: 'unavailable', retryAfterMs: 20 } : ok(value);
    },
  });
  const client = createClient({ transport, limits: { changeBytes: 512, cacheBytes: 256 } });
  const notices = observe(t, client);
  const a = focus('A', 1);
  const b = focus('B', 2);
  await client.open(scope, a);
  await wait(() => focusReports.length >= 2, 'Focus reissued after bounded rate-limit delay');
  assert.deepEqual(focusReports.slice(0, 2), [a, a]);
  client.setFocus(b);
  for (let index = 1; index <= 5; index++) {
    seq = index;
    frames.frames.push(change(seq, 'B', 'turn.chunk', { text: 'long'.repeat(256) }));
    await wait(() => notices.some(notice => notice.kind === 'query' && notice.focus.focusSeq === '2'
      && notice.result.value?.asOfSeq === String(index) && notice.result.value.value.text === 'long'.repeat(256)),
    'Focused page recovered the oversized change');
  }
  assert.equal(client.stats().cacheEntries, 0);
  seq++;
  frames.frames.push(change(seq, 'B'));
  await wait(() => notices.some(notice => notice.kind === 'query' && notice.result.value?.asOfSeq === String(seq)),
    'An uncached current page was refreshed after a change');
  assert.deepEqual(focusReports.at(-1), b);
  assert.equal(board, 6);
  assert(!notices.some(notice => notice.kind === 'sync-error' && notice.code === 'CHANGE_TOO_LARGE'));
});

test('HTTP object identity, scoped revocation and read rate limits govern all pages', async t => {
  let authorized = true;
  let throttle = false;
  let throttledAt = 0;
  let requests = 0;
  const http = createHttpTransport({ baseUrl: 'http://host.test', async fetch(url) {
    assert.match(url.pathname, /\/(turns\/B\/chunks|artifact-versions\/V\/content)$/);
    requests++;
    if (!authorized) return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 });
    if (throttle) {
      throttle = false;
      throttledAt = performance.now();
      return new Response('', { status: 503, headers: { 'retry-after': '1' } });
    }
    return Response.json({ asOfSeq: '0', nextCursor: null, items: [{ text: 'B' }] }, { headers: { 'x-workspace-epoch': 'epoch' } });
  } });
  const base = port();
  const client = createClient({ transport: { ...http, workbench: base.workbench, reportFocus: base.reportFocus,
    openChanges: base.openChanges } });
  const notices = observe(t, client);
  const query = { key: 'turn.chunks', args: { id: 'B' } };
  await client.open(scope, focus(null, 0));
  assert.deepEqual(await client.query({ ...query, objectKey: 'A' }), no('BAD_QUERY'));
  const collection = { key: 'events', args: {}, objectKey: 'A' };
  assert.deepEqual(await client.query(collection), no('BAD_QUERY'));
  assert.deepEqual(await http.query(scope, collection, new AbortController().signal), no('BAD_QUERY'));
  assert.deepEqual(await http.query(scope, { ...query, objectKey: 'A' }, new AbortController().signal), no('BAD_QUERY'));
  assert.equal(requests, 0);
  assert.equal((await client.query(query)).value.value.items[0].text, 'B');
  authorized = false;
  assert.deepEqual(await client.query({ ...query, limit: 1 }), no('FORBIDDEN'));
  assert(notices.some(notice => notice.kind === 'invalidated' && notice.code === 'FORBIDDEN' && notice.objectKey === 'B'));
  assert.deepEqual(await client.query(query), no('FORBIDDEN'));
  assert.equal(requests, 3);
  authorized = true;
  throttle = true;
  assert.equal((await client.query(query)).kind, 'ok');
  assert.equal(requests, 5);
  assert(performance.now() - throttledAt >= 900, 'Read retry honored the Retry-After header');

  let dispose = 0;
  let bridge;
  const mount = await client.mount({ client: scope, focus: focus(null, 0), slot: 'preview', object: { kind: 'artifact', id: 'A' },
    objectVersion: 'V' }, {
    async resolve() {
      return ok([{ id: 'preview', revision: '1', slot: 'preview', mode: 'isolated', contentRef: 'granted-bundle',
        queries: ['artifact.version'], commands: [] }]);
    },
  }, {
    async mount(_, port) { bridge = port; return () => { dispose++; }; },
  });
  assert.equal(mount.kind, 'mounted');
  authorized = false;
  assert.deepEqual(await client.download('V', new WritableStream()), no('FORBIDDEN'));
  assert.equal(dispose, 1);
  assert.deepEqual(await bridge.query({ key: 'artifact.version', args: {} }), no('STALE_MOUNT'));
});

test('HTTP SSE distinguishes a split reset frame and limits one oversized frame', async () => {
  const packet = (values, maxEventBytes) => createHttpTransport({ baseUrl: 'http://host.test', maxEventBytes,
    fetch: async () => new Response(new ReadableStream({
      start(controller) {
        for (const part of values) controller.enqueue(new TextEncoder().encode(part));
        controller.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } }),
  });
  const after = { streamEpoch: 'epoch', seq: '0' };
  const signal = new AbortController().signal;
  assert.deepEqual(await Array.fromAsync(packet([': heartbeat\r', '\n\r\n', 'event: reset-required\r\n', 'data: {}\r', '\n\r\n'], 90)
    .openChanges(scope, after, signal)), [{ kind: 'opened' }, { kind: 'reset-required' }]);
  assert.deepEqual(await Array.fromAsync(packet(['event: change\n', 'data: ' + '长'.repeat(10)], 25)
    .openChanges(scope, after, signal)), [{ kind: 'opened' }, { kind: 'too-large' }]);
});

test('HTTP command receipts retain pairing and cross-workspace identifiers', async () => {
  let payload;
  const http = createHttpTransport({ baseUrl: 'http://host.test', fetch: async () =>
    payload ? Response.json(payload, { headers: { 'x-workspace-epoch': 'epoch' } })
      : new Response('', { status: 503, headers: { 'retry-after': '1' } }),
  });
  for (const receipt of [
    { commandId: 'a', status: 'APPLIED', targetId: 'device', pairCode: 'example' },
    { commandId: 'b', status: 'ACCEPTED', linkId: 'link' },
  ]) {
    payload = receipt;
    const result = await http.command({ scope, streamEpoch: 'epoch', kind: 'command',
      command: { commandId: receipt.commandId, type: 'fixture.command', args: {} } }, new AbortController().signal);
    assert.deepEqual(result, ok(receipt));
  }
  payload = undefined;
  const pending = { scope, streamEpoch: 'epoch', kind: 'command', command: { commandId: 'c', type: 'fixture.command', args: {} } };
  assert.deepEqual(await http.command(pending, new AbortController().signal), { kind: 'unknown', retryAfterMs: 1000 });
});
