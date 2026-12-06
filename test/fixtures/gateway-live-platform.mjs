import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eventually, fixture, lease } from './host.mjs';
import { publicFeedTimeoutMs } from './gateway-public-feeds.mjs';

export async function gatewayFixture(t, options) {
  const { githubWorkspace, ...hostOptions } = options ?? {};
  const webhookSecrets = { a: randomUUID(), b: randomUUID() };
  const endpoints = new Map();
  const acknowledged = [];
  const sent = [];
  const modes = new Map();
  const receipts = new Map();
  const pages = new Map();
  const viewId = randomUUID();
  let focusSeq = 0;
  let priorScope = null;
  const receiptKey = ({ operationId, dispatchGeneration }) => `${operationId}/${dispatchGeneration}`;

  const f = await fixture(t, {
    ...hostOptions,
    channelFixture: {
      entry: new URL('./gateway-host-extension.mjs', import.meta.url),
      files: {
        'gateway-binding.mjs': new URL('../../extensions/personal-agent.channel-gateway/dist/index.js', import.meta.url),
        'gateway-public-feeds.mjs': new URL('./gateway-public-feeds.mjs', import.meta.url),
        'node_modules/@personal-agent/gateway-sdk/package.json': new URL('../../packages/gateway-sdk/package.json', import.meta.url),
        'node_modules/@personal-agent/gateway-sdk/dist/index.js': new URL('../../packages/gateway-sdk/dist/index.js', import.meta.url),
      },
      configuration(name) {
        const channel = name.at(-1);
        const feedSource = channel === 'a' ? 'usgs' : 'github';
        return { feedSource };
      },
      credentials: { a: webhookSecrets.a, b: webhookSecrets.b },
      workspaces: { b: githubWorkspace },
      participants: { a: ['subscription-usgs'], b: ['subscription-github'] },
      async platform(name, method, input, response) {
        let result = {};
        switch (method) {
          case 'ready': endpoints.set(name, input.port); break;
          case 'ack': {
            const workspace = name === 'fixture.channel-b' ? githubWorkspace : undefined;
            const snapshot = await f.api('/workbench', { workspace });
            assert.equal(snapshot.status, 200);
            acknowledged.push({ name, ...input, durableInputs: snapshot.data.pendingInputs.map(row => row.inputId) });
            break;
          }
          case 'dispose':
            appendFileSync(join(f.directory, 'platform-dispositions.jsonl'), JSON.stringify({ name, ...input }) + '\n', { flush: true });
            break;
          case 'read': {
            const page = pages.get(input.streamKey) ?? [];
            result = page.slice(input.cursor === null ? 0 : page.findLastIndex(item => item.cursor === input.cursor) + 1);
            break;
          }
          case 'send': {
            sent.push(input);
            const mode = modes.get(input.target.threadRef);
            const evidence = mode === 'missing-thread' ? { kind: 'not-sent', code: 'THREAD_NOT_FOUND', retryable: false }
              : { kind: 'accepted', evidenceRef: `platform/${input.operationId}`, platformMessageId: randomUUID() };
            receipts.set(receiptKey(input), evidence);
            if (mode === 'lose-response') return response.destroy();
            result = { evidence, exitAfterSend: mode === 'exit-after-send' };
            break;
          }
          case 'lookup': result = receipts.get(receiptKey(input)) ?? { kind: 'unknown', reason: 'PLATFORM_LOOKUP_EMPTY' }; break;
          default: throw new Error(`Unexpected platform call ${method}`);
        }
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify(result));
      },
    },
  });

  const signed = (payload, channel = 'a') => {
    const body = JSON.stringify(payload);
    return { body, signature: 'sha256=' + createHmac('sha256', webhookSecrets[channel]).update(body).digest('hex') };
  };
  const action = (channel, method, input, detached = false) => f.action(`fixture.channel-${channel}`, 'channel', method, input, detached,
    method === 'feed' ? publicFeedTimeoutMs + 5000 : undefined);
  const port = (id, port, method, input) => f.action(`fixture.${id}`, port, method, input);
  const claim = async (id, kind) => {
    const value = await eventually(() => port(id, 'work', 'claim', randomUUID()), value => value?.work, 'Claim work');
    if (kind) assert.equal(value.work.kind, kind);
    return value;
  };
  return {
    ...f,
    acknowledged, sent, modes, receipts, pages, endpoints, signed, receiptKey, action, port,
    dispositions: () => readFileSync(join(f.directory, 'platform-dispositions.jsonl'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)),
    journalInput(workspace, inputId) {
      const path = join(f.config.dataDirectory, 'workspaces', workspace, 'events.jsonl');
      const journal = readFileSync(path, 'utf8');
      assert.ok(Object.values(webhookSecrets).every(secret => !journal.includes(secret)), 'Journal exposed a signing key');
      const commits = journal.trimEnd().split('\n').map(line => JSON.parse(line));
      assert.ok(commits.every(commit => commit.workspaceId === workspace));
      return commits.flatMap(commit => commit.changes)
        .find(change => change.table === 'inputs' && change.row.id === inputId)?.row;
    },
    async restart() {
      endpoints.clear();
      await f.restart(undefined, { reloadConfig: true });
    },
    async webhook(channel, payload, { signatureFrom = channel, dropAdmission = false } = {}) {
      const name = `fixture.channel-${channel}`;
      const listening = await eventually(() => endpoints.get(name), Boolean, `Webhook socket for ${name}`);
      const { body, signature } = signed(payload, signatureFrom);
      const result = await fetch(`http://127.0.0.1:${listening}/webhook`, {
        method: 'POST', body, signal: AbortSignal.timeout(8_000),
        headers: { 'x-hub-signature-256': signature, 'x-fixture-drop-admission-response': dropAdmission ? '1' : '0' },
      });
      return { status: result.status, result: await result.json() };
    },
    async authorizeSends(connectorId) {
      const response = await f.command('grant.put', {
        connectorId, resourceScope: '*', actions: ['channel.send'], limits: { maxDispatches: 20 },
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      });
      assert.equal(response.status, 200, JSON.stringify(response.data));
    },
    claim,
    async completeReplies(count = 1) {
      for (let completed = 0; completed < count;) {
        const work = await claim('agent');
        if (work.work.kind === 'RESOLVE_INPUT') {
          assert.deepEqual(await port('agent', 'work', 'report', {
            ...lease(work), outcome: 'SUCCEEDED', result: { kind: 'chat' },
          }), { status: 'SUCCEEDED' });
        } else {
          assert.equal(work.work.kind, 'REPLY');
          const focus = await f.api(`/views/${viewId}`, {
            method: 'PUT', payload: { focusScopeId: priorScope, focusSeq: String(++focusSeq) },
          });
          assert.equal(focus.status, 200, JSON.stringify(focus.data));
          priorScope = work.work.scopeId;
          const final = { ...lease(work), outcome: 'SUCCEEDED', result: { text: 'Reply to ' + work.work.text, artifactVersionIds: [] } };
          assert.deepEqual(await port('agent', 'work', 'report', final), { status: 'SUCCEEDED' });
          assert.deepEqual(await port('agent', 'work', 'report', final), { status: 'SUCCEEDED' });
          completed++;
        }
      }
    },
    async terminalNotifications({ streamEpoch, asOfSeq }, ids) {
      const response = await f.api(`/changes?after=${streamEpoch}:${asOfSeq}`, { signal: AbortSignal.timeout(6000) });
      assert.equal(response.status, 200);
      const text = new TextDecoder();
      const terminal = new Map();
      let frame = '';
      for await (const chunk of response.body) {
        frame += text.decode(chunk, { stream: true });
        const available = frame.split('\n\n');
        frame = available.pop();
        for (const event of available) {
          const data = event.split('\n').find(line => line.startsWith('data: '));
          if (!data) continue;
          const { kind, objectId, data: notification } = JSON.parse(data.slice(6));
          if (kind === 'notification.changed' && ids.includes(objectId) && notification.operationStatus === 'RESOLVED') {
            terminal.set(objectId, notification.status);
          }
        }
        if (terminal.size === ids.length) return terminal;
      }
      assert.fail('Change stream ended before both notifications resolved');
    },
    operation(operationId, status) {
      return eventually(async () => (await f.runtime('/execution-status')).data.operations
        .find(operation => operation.operationId === operationId), value => value?.status === status, `Operation ${status}`);
    },
  };
}
