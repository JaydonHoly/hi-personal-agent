import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GatewayAuthority } from '../fixtures/gateway-authority.mjs';
import { connect } from '../fixtures/gateway-ipc.mjs';
import { publicFeedTimeoutMs } from '../fixtures/gateway-public-feeds.mjs';

const entry = new URL('../fixtures/gateway-process.mjs', import.meta.url);
const proof = 'fixture-source';
const first = { proof, id: 'a', author: 'alice', room: 'work', topic: 'one', body: 'first' };
const second = { ...first, id: 'b', topic: 'two', body: 'second' };
const third = { ...first, id: 'c', body: 'third' };
const route = ({ room, topic, id }) => ({
  connectorId: 'primary', conversationRef: room, threadRef: topic, replyToRef: id,
});
const available = { timeout: 10_000 };

function harness(t, workspaceId = 'personal') {
  const directory = mkdtempSync(join(tmpdir(), 'gateway-test-'));
  const path = join(directory, 'events.jsonl');
  const fixture = { authority: new GatewayAuthority(path, workspaceId), acknowledged: [], sent: [] };
  const instances = [];
  t.after(async () => {
    await Promise.all(instances.map(({ exit }) => exit()));
    rmSync(directory, { recursive: true, force: true });
  });

  fixture.reopen = () => {
    fixture.authority = new GatewayAuthority(path, workspaceId);
  };
  fixture.commits = () => readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));

  fixture.start = (connector, generation, overrides = {}) => {
    fixture.authority.activate(connector, generation);
    const child = fork(entry, [connector, proof], { execArgv: [], windowsHide: true });
    const exited = once(child, 'exit');
    const call = connect(child, {
      admit: (input) => fixture.authority.admit(input),
      checkpoint: ({ streamKey }) => fixture.authority.checkpoint(connector, streamKey),
      advance: ({ streamKey, expectedVersion, cursor }) => {
        const next = fixture.authority.advance(connector, generation, streamKey, expectedVersion, cursor);
        if (!next) throw new Error('Checkpoint write refused');
        return next;
      },
      authorize: (claim) => fixture.authority.authorize(connector, generation, claim),
      recordDisposition: (key, code) => fixture.authority.recordDisposition(connector, key, code),
      report: (receipt) => fixture.authority.report(receipt),
      ack: (id) => { fixture.acknowledged.push(id); },
      send: (permit) => {
        fixture.sent.push(permit);
        return { kind: 'accepted', evidenceRef: `receipt-${permit.operationId}` };
      },
      ...overrides,
    });
    const instance = {
      receive: (message) => call('receive', [message]),
      poll: () => call('poll', []),
      feed: (source) => call('feed', [source]),
      publish: (claim) => call('publish', [claim]),
      report: (receipt) => call('report', [receipt]),
      stop: () => call('stop', []),
      exit() {
        if (child.connected) child.kill();
        return exited;
      },
    };
    instances.push(instance);
    return instance;
  };
  return fixture;
}

test('callback confirms only durable intake and terminal replies use their original thread', available, async (t) => {
  const fixture = harness(t);
  const entered = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  let delayFirst = true;
  const channel = fixture.start('primary', '1', {
    async admit(input) {
      if (!delayFirst) return fixture.authority.admit(input);
      delayFirst = false;
      entered.resolve();
      await proceed.promise;
      fixture.authority.admit(input);
      throw new Error('Admission response lost');
    },
  });
  assert.deepEqual(await channel.receive({ ...first, proof: 'untrusted' }), {
    kind: 'rejected', code: 'UNAUTHENTICATED',
  });
  const pending = channel.receive(first);
  await entered.promise;
  assert.deepEqual(fixture.acknowledged, []);
  proceed.resolve();
  assert.deepEqual(await pending, { kind: 'unknown' });
  assert.deepEqual(fixture.acknowledged, []);

  fixture.reopen();
  const replay = await channel.receive(first);
  assert.deepEqual(replay, { kind: 'duplicate', inputId: '1', receivedSeq: '1' });
  assert.deepEqual(await channel.receive({ ...first, body: 'changed' }), {
    kind: 'rejected', code: 'IDEMPOTENCY_CONFLICT',
  });
  const next = await channel.receive(second);
  assert.deepEqual(next, { kind: 'committed', inputId: '2', receivedSeq: '2' });
  assert.deepEqual(fixture.acknowledged, ['a', 'b']);

  const earlier = fixture.authority.finalize('earlier', replay.inputId, 'reply one');
  const newer = fixture.authority.finalize('newer', next.inputId, 'reply two');
  const repeated = fixture.authority.finalize('earlier', next.inputId, 'changed finalization');
  assert.deepEqual(repeated, earlier);
  const [reply, duplicate] = await Promise.all([channel.publish(earlier), channel.publish(repeated)]);
  assert.deepEqual([reply.kind, duplicate.kind].sort(), ['evidence', 'not-permitted']);
  const accepted = reply.kind === 'evidence' ? reply : duplicate;
  assert.deepEqual(accepted, {
    kind: 'evidence', operationId: earlier.operationId, dispatchGeneration: '1',
    evidence: { kind: 'accepted', evidenceRef: `receipt-${earlier.operationId}` },
  });
  assert.equal((await channel.publish(newer)).kind, 'evidence');
  assert.deepEqual(fixture.sent.map(({ target, payload }) => [target, payload.text]), [
    [route(first), 'reply one'], [route(second), 'reply two'],
  ]);
});

test('polling resumes its last durable cursor and refuses the retired instance generation', available, async (t) => {
  const fixture = harness(t);
  const forbidden = { ...third, id: 'denied', author: 'denied-participant' };
  const page = [first, second, forbidden, third, { ...third, id: 'unsupported', unsupported: true }]
    .map((message, index) => ({ cursor: String(index + 1), message }));
  const readFrom = [];
  const cursorCommands = [];
  const read = (cursor) => {
    readFrom.push(cursor);
    return page.slice(Number(cursor));
  };
  const channel = fixture.start('primary', '1', {
    read,
    advance({ streamKey, expectedVersion, cursor, commandId }) {
      cursorCommands.push({ cursor, commandId });
      if (cursor === '2') throw new Error('Checkpoint transport stopped before write');
      return fixture.authority.advance('primary', '1', streamKey, expectedVersion, cursor);
    },
  });
  await assert.rejects(channel.poll(), /Checkpoint transport stopped/);
  assert.equal(fixture.authority.inputs.size, 2);
  assert.equal(fixture.authority.checkpoint('primary', 'inbox').cursor, '1');
  await channel.exit();
  fixture.reopen();

  let loseAdmission = true;
  const restored = fixture.start('primary', '2', {
    read,
    admit(input) {
      if (input.participantRef === forbidden.author) return { kind: 'rejected', code: 'FORBIDDEN' };
      if (input.text === third.body && loseAdmission) {
        loseAdmission = false;
        throw new Error('Admission transport unavailable');
      }
      return fixture.authority.admit(input);
    },
    advance({ streamKey, expectedVersion, cursor, commandId }) {
      cursorCommands.push({ cursor, commandId });
      return fixture.authority.advance('primary', '2', streamKey, expectedVersion, cursor);
    },
  });
  assert.equal(fixture.authority.advance('primary', '1', 'inbox', '1', '3'), null);
  assert.deepEqual(await restored.poll(), [
    { kind: 'duplicate', inputId: '2', receivedSeq: '2' },
    { kind: 'rejected', code: 'FORBIDDEN' },
    { kind: 'unknown' },
  ]);
  assert.equal(fixture.authority.checkpoint('primary', 'inbox').cursor, '3');
  assert.ok([...fixture.authority.dispositions.values()].some(({ source, code }) =>
    source === JSON.stringify([forbidden.room, forbidden.id]) && code === 'FORBIDDEN'));
  assert.deepEqual(await restored.poll(), [
    { kind: 'committed', inputId: '3', receivedSeq: '3' },
  ]);
  assert.deepEqual(readFrom, [null, '1', '3']);
  assert.equal(fixture.authority.checkpoint('primary', 'inbox').cursor, '5');
  assert.equal(fixture.authority.dispositions.size, 2);
  const retried = cursorCommands.filter(({ cursor }) => cursor === '2');
  assert.equal(retried.length, 2);
  assert.equal(retried[0].commandId, retried[1].commandId);
  assert.notEqual(retried[0].commandId, cursorCommands[0].commandId);
});

test('lost authorization and ambiguous send stay on the original operation', available, async (t) => {
  const fixture = harness(t);
  const cases = new Map();
  const channel = fixture.start('primary', '2', {
    authorize(claim) {
      const response = fixture.authority.authorize('primary', '2', claim);
      if (cases.get(claim.operationId) === 'lost-permit' && response.kind === 'permitted') {
        throw new Error('Authorization response lost');
      }
      return response;
    },
    send(permit) {
      fixture.sent.push(permit);
      if (cases.get(permit.operationId) === 'thread-missing') {
        return { kind: 'not-sent', code: 'THREAD_NOT_FOUND', retryable: false };
      }
      throw Object.assign(new Error('Connection dropped after platform invocation'), { code: 'ECONNRESET' });
    },
  });
  const { inputId } = await channel.receive(first);
  const lost = fixture.authority.finalize('lost', inputId, 'authorization lost');
  const failed = fixture.authority.finalize('failed', inputId, 'thread missing');
  const unknown = fixture.authority.finalize('unknown', inputId, 'response lost');
  cases.set(lost.operationId, 'lost-permit');
  cases.set(failed.operationId, 'thread-missing');

  assert.deepEqual(await channel.publish(lost), { kind: 'authorization-unknown', operationId: lost.operationId });
  assert.equal(fixture.sent.length, 0);
  const missingThread = await channel.publish(failed);
  assert.deepEqual(missingThread, {
    kind: 'evidence', operationId: failed.operationId, dispatchGeneration: '2',
    evidence: { kind: 'not-sent', code: 'THREAD_NOT_FOUND', retryable: false },
  });
  const uncertain = await channel.publish(unknown);
  assert.deepEqual(uncertain, {
    kind: 'evidence', operationId: unknown.operationId, dispatchGeneration: '2',
    evidence: { kind: 'unknown', reason: 'CHANNEL_RESPONSE_LOST' },
  });
  fixture.reopen();
  for (const claim of [lost, failed, unknown]) {
    assert.equal((await channel.publish(claim)).kind, 'not-permitted');
    assert.equal((await channel.publish({ ...claim, commandId: 'new-command' })).kind, 'not-permitted');
  }
  assert.deepEqual(fixture.sent.map(({ operationId }) => operationId), [failed.operationId, unknown.operationId]);
  assert.deepEqual(fixture.sent.map(({ target }) => target), [route(first), route(first)]);
  assert.deepEqual([...fixture.authority.deliveries].map(([operation, { state }]) => [operation, state]).sort(), [
    [failed.operationId, 'RESOLVED'], [lost.operationId, 'DISPATCHED'], [unknown.operationId, 'RECONCILE'],
  ]);
  const receipt = { operationId: unknown.operationId, dispatchGeneration: uncertain.dispatchGeneration };
  const verified = { kind: 'accepted', evidenceRef: 'platform-query-confirmed' };
  assert.deepEqual(await channel.report({ ...receipt, commandId: 'confirm', receiptKey: 'verified', evidence: verified }), {
    status: 'RESOLVED',
  });
  assert.deepEqual(await channel.report({ ...receipt, commandId: 'late', receiptKey: 'stale', evidence: uncertain.evidence }), {
    status: 'RESOLVED',
  });
  fixture.reopen();
  assert.deepEqual(fixture.authority.deliveries.get(unknown.operationId).evidence, verified);
});

test('cancel and hard exit preserve in-flight identities while another channel keeps accepting', available, async (t) => {
  const fixture = harness(t);
  let inFlight = Promise.withResolvers();
  const send = (permit) => {
    const response = inFlight;
    response.resolve(permit);
    return new Promise(() => {});
  };
  const primary = fixture.start('primary', '1', { send });
  const secondary = fixture.start('secondary', '1');
  const intake = await primary.receive(first);
  const stopped = fixture.authority.finalize('stopped', intake.inputId, 'interrupted reply');
  const waiting = primary.publish(stopped);
  await inFlight.promise;
  await primary.stop();
  const cancelled = await waiting;
  assert.deepEqual(cancelled, {
    kind: 'evidence', operationId: stopped.operationId, dispatchGeneration: '1',
    evidence: { kind: 'unknown', reason: 'CANCELLED_IN_FLIGHT' },
  });
  assert.equal((await primary.receive(second)).kind, 'unavailable');
  await primary.exit();

  inFlight = Promise.withResolvers();
  const replacement = fixture.start('primary', '2', { send });
  const killed = fixture.authority.finalize('killed', intake.inputId, 'interrupted by exit');
  const disconnected = assert.rejects(replacement.publish(killed), /IPC disconnected/);
  const originalPermit = await inFlight.promise;
  await replacement.exit();
  await disconnected;

  assert.equal((await secondary.receive(first)).kind, 'committed');
  const recovered = fixture.start('primary', '3');
  assert.equal((await recovered.receive(first)).inputId, intake.inputId);
  assert.equal((await recovered.publish(killed)).kind, 'not-permitted');
  assert.equal(originalPermit.operationId, killed.operationId);
  assert.equal(originalPermit.dispatchGeneration, '2');
  assert.deepEqual(originalPermit.target, route(first));
  assert.deepEqual(fixture.sent, []);
  const originalRecord = fixture.authority.deliveries.get(killed.operationId);
  assert.equal(originalRecord.state, 'DISPATCHED');
  assert.equal(originalRecord.dispatchGeneration, '2');
});

test('the bound workspace keeps the original task and reply and excludes private routing fields', available, async (t) => {
  const personal = harness(t, 'personal');
  const shared = harness(t, 'shared');
  const original = personal.start('primary', '1');
  const other = shared.start('primary', '1');
  const task = { kind: 'task', id: 'existing-personal-task' };
  const artifact = { kind: 'artifact', id: 'personal-artifact', versionId: 'published-version' };
  const privateMarker = 'fixture-private-key';
  const continued = await original.receive({ ...first, refs: [task, { ...artifact, apiKey: privateMarker, workspaceId: 'shared' }], untrustedRouting: {
    workspaceId: 'shared', apiKey: privateMarker, replyRoute: { ...route(first), connectorId: 'foreign', workspaceId: 'shared' },
  } });
  assert.equal(continued.kind, 'committed');
  assert.equal((await other.receive(first)).kind, 'committed');

  personal.reopen();
  shared.reopen();
  const stored = [...personal.authority.inputs.values()][0].input;
  assert.deepEqual(stored.refs, [task, artifact]);
  assert.deepEqual(stored.replyRoute, route(first));
  assert.equal(Object.hasOwn(stored, 'workspaceId'), false);
  assert.equal(JSON.stringify(personal.commits()).includes(privateMarker), false);
  assert.deepEqual([...shared.authority.inputs.values()][0].input.refs, []);
  for (const commit of personal.commits()) assert.equal(commit.workspaceId, 'personal');
  for (const commit of shared.commits()) assert.equal(commit.workspaceId, 'shared');

  const claim = personal.authority.finalize('continued', continued.inputId, 'Personal workspace reply');
  assert.equal((await other.publish(claim)).kind, 'not-permitted');
  assert.equal((await original.publish(claim)).kind, 'evidence');
  assert.deepEqual(shared.sent, []);
  assert.deepEqual(personal.sent[0].target, route(first));
  assert.equal(personal.sent[0].operationId, claim.operationId);
});

test('public USGS and GitHub signals reach the workspace JSONL fixture from isolated channels', {
  timeout: publicFeedTimeoutMs + 8000, skip: process.env.PA_TEST_PUBLIC_FEEDS !== '1',
}, async (t) => {
  const fixture = harness(t, 'external-signals');
  const usgs = fixture.start('usgs', '1');
  const github = fixture.start('github', '1');
  const signals = await Promise.all([usgs.feed('usgs'), github.feed('github')]);
  fixture.reopen();
  for (const { source, key, text, result } of signals) {
    assert.equal(result.kind, 'committed');
    const stored = [...fixture.authority.inputs.values()].find(row => row.receipt.inputId === result.inputId);
    assert.equal(stored.input.sourceMessageKey, `${source}:${key}`);
    assert.equal(stored.input.participantRef, `subscription-${source}`);
    assert.equal(stored.input.replyRoute.connectorId, source);
    assert.equal(stored.input.text, text);
  }
  assert.equal(fixture.authority.inputs.size, 2);
  t.diagnostic(`USGS ${signals[0].key}, GitHub ${signals[1].key}`);
});
