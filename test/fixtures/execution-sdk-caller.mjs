import assert from 'node:assert/strict';
import { createExecution, decideReceipt, decideWorkerLoss, validatePlan } from '@personal-agent/execution-sdk';

const run = { taskId: 'task-1', runId: 'run-1', revisionNo: '1' };
const step = { key: 'solve', capability: 'solver', major: 1, action: 'solve', dependsOn: [], outputKeys: ['solution'],
  required: true, retryLimit: 2 };
const plan = { run, steps: [step] };
const outputs = new Set(['solution']);
assert.deepEqual(validatePlan(plan, outputs), { valid: true });
assert.equal(validatePlan({ steps: [step, step] }, outputs).code, 'DUPLICATE_STEP');
assert.equal(validatePlan({ steps: [step, { ...step, key: 'next', dependsOn: [step.key, step.key] }] }, outputs).code, 'DUPLICATE_DEPENDENCY');
assert.equal(validatePlan({ steps: [{ ...step, dependsOn: ['missing'] }] }, outputs).code, 'UNKNOWN_DEPENDENCY_OR_OUTPUT');
assert.equal(validatePlan(plan, new Set()).code, 'UNKNOWN_DEPENDENCY_OR_OUTPUT');
assert.equal(validatePlan({ steps: [{ ...step, dependsOn: [step.key] }] }, outputs).code, 'DEPENDENCY_CYCLE');

const loss = { now: 24, deadlineAt: 25, attemptsRemaining: 1, canResume: true };
assert.equal(decideWorkerLoss(loss), 'READY');
assert.equal(decideWorkerLoss({ ...loss, canResume: false }), 'FAILED');
assert.equal(decideWorkerLoss({ ...loss, now: 25, operationStatus: 'PREPARED' }), 'RESOLVE_UNSENT');
assert.equal(decideWorkerLoss({ ...loss, now: 25, operationStatus: 'DISPATCHED' }), 'RECONCILE');

const operation = { operationId: 'op-1', status: 'DISPATCHED', dispatchGeneration: '2', externalRef: 'native-job',
  externalSequence: '9223372036854775806', recoveryUncertain: false };
const receipt = { dispatchGeneration: '2', externalRef: 'native-job', externalSequence: '9223372036854775807',
  outcome: 'FAILED', effect: 'NONE' };
const facts = { operation, receipt, verifiedReconciliation: false, retryableNotSent: true,
  attemptsRemaining: 1, retryAuthorized: true };
assert.deepEqual(decideReceipt(facts), { kind: 'retry' });
assert.deepEqual(decideReceipt({ ...facts, attemptsRemaining: 0 }), { kind: 'resolve', outcome: 'FAILED', effect: 'NONE' });
assert.deepEqual(decideReceipt({ ...facts, receipt: { ...receipt, dispatchGeneration: '1' } }), { kind: 'keep' });
assert.deepEqual(decideReceipt({ ...facts, receipt: { ...receipt, externalRef: 'other', externalSequence: '9223372036854775805' } }),
  { kind: 'keep' });
assert.deepEqual(decideReceipt({ ...facts, receipt: { ...receipt, externalRef: 'other' } }), { kind: 'reference-conflict' });
assert.deepEqual(decideReceipt({ ...facts, receipt: { ...receipt, outcome: 'WAITING_EXTERNAL', effect: 'UNKNOWN' } }), { kind: 'wait-external' });
assert.deepEqual(decideReceipt({ ...facts, receipt: { ...receipt, effect: 'PARTIAL' } }), { kind: 'partial' });
assert.deepEqual(decideReceipt({ ...facts, operation: { ...operation, status: 'RECONCILE', evidenceConflict: 'OUTCOME' },
  receipt: { ...receipt, externalSequence: operation.externalSequence, effect: 'PARTIAL' } }), { kind: 'partial' });
const terminal = { ...operation, status: 'RESOLVED', outcome: 'SUCCEEDED', effect: 'APPLIED' };
assert.deepEqual(decideReceipt({ ...facts, operation: terminal, receipt: { ...receipt, outcome: 'SUCCEEDED', effect: 'APPLIED' } }),
  { kind: 'advance-sequence', externalSequence: receipt.externalSequence });
assert.equal(decideReceipt({ ...facts, operation: terminal, receipt: { ...receipt, outcome: 'UNSUPPORTED' } }).kind, 'outcome-conflict');
assert.deepEqual(decideReceipt({ ...facts, operation: terminal }),
  { kind: 'outcome-conflict', externalSequence: receipt.externalSequence, ordered: true });
assert.deepEqual(decideReceipt({ ...facts, operation: terminal, receipt: { dispatchGeneration: '2', effect: 'PARTIAL' } }),
  { kind: 'outcome-conflict', externalSequence: operation.externalSequence, ordered: false });
assert.deepEqual(decideReceipt({ ...facts, previousReceipt: 'ATTACHED' }), { kind: 'keep' });
assert.deepEqual(decideReceipt({ ...facts, previousReceipt: 'UNATTACHED' }), { kind: 'retry' });
const restored = { ...facts, operation: { ...operation, status: 'RECONCILE', recoveryUncertain: true },
  receipt: { ...receipt, dispatchGeneration: '3' }, verifiedReconciliation: true };
assert.deepEqual(decideReceipt({ ...restored, previousReceipt: 'ATTACHED' }), { kind: 'keep' });
assert.deepEqual(decideReceipt({ ...restored, verifiedReconciliation: false }), { kind: 'keep' });
assert.deepEqual(decideReceipt({ ...restored, requireMatchingGenerationOnRestore: true }), { kind: 'keep' });
assert.deepEqual(decideReceipt(restored), { kind: 'resolve', outcome: 'FAILED', effect: 'NONE' });

const calls = [];
const never = new Promise(() => {});
const results = {
  submit: { kind: 'confirmed', value: { run } },
  claim: { kind: 'confirmed', value: null },
  renew: { kind: 'rejected', code: 'LEASE_STALE' },
  report: { kind: 'unavailable', retryAfterMs: 200 },
  prepareOperation: { kind: 'confirmed', value: { operationId: 'op-1', status: 'PREPARED', dispatchGeneration: '0', paramsDigest: 'frozen' } },
  authorizeDispatch: { kind: 'unknown' },
  receipt: { kind: 'confirmed', value: { status: 'RESOLVED' } },
  getRun: { kind: 'confirmed', value: { run, mode: 'ACTIVE', items: [], asOfSeq: '5' } },
};
const sdk = createExecution(async (method, request, signal) => {
  calls.push([method, request, signal]);
  if (request.commandId === 'lost') throw new Error('Connection closed');
  if (request.commandId === 'pending') return never;
  return results[method];
});
const lease = { attemptId: 'attempt-1', leaseToken: 'lease-1', commandId: 'original' };
const requests = {
  submit: { commandId: 'submit', plan },
  claim: { commandId: 'claim' },
  renew: lease,
  report: { ...lease, outcome: 'SUCCEEDED' },
  prepareOperation: { ...lease, connectorId: 'connection', actionKind: 'solve', params: null },
  authorizeDispatch: { ...lease, operationId: 'op-1' },
  receipt: { ...receipt, commandId: 'receipt', operationId: 'op-1', receiptKey: 'native-receipt',
    connectorId: 'connection', evidenceRef: 'native-proof' },
  getRun: { run, cursor: 'page-1' },
};
const signal = new AbortController().signal;
for (const [method, request] of Object.entries(requests)) {
  assert.deepEqual(await sdk[method](request, signal), results[method]);
  assert.deepEqual(calls.at(-1), [method, request, signal]);
}
assert.equal(calls.length, Object.keys(requests).length);
assert.deepEqual(await sdk.report({ ...requests.report, commandId: 'lost' }), { kind: 'unknown' });
const aborted = new AbortController();
const pending = sdk.report({ ...requests.report, commandId: 'pending' }, aborted.signal);
aborted.abort();
assert.deepEqual(await pending, { kind: 'unknown' });
const count = calls.length;
assert.deepEqual(await sdk.submit(requests.submit, aborted.signal), { kind: 'unavailable' });
assert.equal(calls.length, count);
