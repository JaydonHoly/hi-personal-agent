import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bashTool, runTurn } from '../../packages/agent-sdk/dist/src/agent.js';
import { assembleContext } from '../../packages/agent-sdk/dist/src/session.js';

const context = {
  system: 'Only run authorized jobs.',
  history: [{ id: 'previous', role: 'assistant', content: 'Earlier reply' }],
  input: { id: 'current', text: 'Run a synthetic write.' },
};
const options = {
  turnId: 'fixture-turn', maxModelRequests: 4, maxToolCalls: 2, maxOutputTokens: 100,
  signal: AbortSignal.timeout(3000),
};

test('the standalone SDK preserves context and stops the tool batch when a result is unknown', async () => {
  assert.deepEqual((await assembleContext(context)).map(({ id, role }) => [id, role]),
    [['system', 'system'], ['previous', 'assistant'], ['current', 'user']]);
  const events = [];
  const calls = [];
  let requests = 0;
  const unknown = { kind: 'unknown', operationRef: 'caller-owned-operation' };
  const result = await runTurn({
    async adapter(request) {
      requests++;
      assert.equal(request.messages.at(-1).content, context.input.text);
      assert.deepEqual(request.tools.map(tool => tool.name), ['bash']);
      return { content: 'Beginning.', toolCalls: [
        { id: 'invalid', name: 'bash', arguments: '{"target":"unexpected","script":"no"}' },
        { id: 'valid', name: 'bash', arguments: '{"target":"allowed","script":"first"}' },
        { id: 'tail', name: 'bash', arguments: '{"target":"allowed","script":"second"}' },
      ] };
    },
    readContext: async () => context,
    onEvent: async event => { events.push(event); },
    tools: [bashTool(['allowed'])],
    invokeTool: async call => { calls.push(call); return unknown; },
  }, options);
  assert.deepEqual(result, { status: 'waiting', waitingOn: unknown });
  assert.equal(requests, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.script, 'first');
  assert.deepEqual(events, [
    { kind: 'delta', text: 'Beginning.' },
    { kind: 'tool-result', result: unknown, callRef: calls[0].callRef },
  ]);
});

test('the SDK rejects an unknown result without an original operation reference', async () => {
  let invoked = 0;
  const result = await runTurn({
    adapter: async () => ({ content: '', toolCalls: [
      { id: 'one', name: 'bash', arguments: '{"target":"allowed","script":"first"}' },
      { id: 'two', name: 'bash', arguments: '{"target":"allowed","script":"second"}' },
    ] }),
    readContext: async () => context,
    onEvent: async () => {},
    tools: [bashTool(['allowed'])],
    invokeTool: async () => { invoked++; return { kind: 'unknown' }; },
  }, options);
  assert.deepEqual(result, { status: 'failed', code: 'HOST_FAILED' });
  assert.equal(invoked, 1);
});

test('tool budget and port failures seal the SDK turn with its published text', async () => {
  for (const [budget, code] of [[0, 'BUDGET_EXHAUSTED'], [2, 'HOST_FAILED']]) {
    let invoked = 0;
    const events = [];
    const result = await runTurn({
      adapter: async () => ({ content: 'Started.', toolCalls: ['first', 'tail'].map(id => ({
        id, name: 'bash', arguments: JSON.stringify({ target: 'allowed', script: id }),
      })) }),
      readContext: async () => context,
      onEvent: async event => { events.push(event); },
      tools: [bashTool(['allowed'])],
      invokeTool: async () => {
        invoked++;
        throw Object.assign(new Error('Fixture port stopped'), { code: 'TOOL_EXECUTION' });
      },
    }, { ...options, maxToolCalls: budget });
    assert.deepEqual(result, { status: 'failed', code });
    assert.equal(invoked, budget === 0 ? 0 : 1);
    assert.deepEqual(events, [{ kind: 'delta', text: 'Started.' }]);
  }
});
