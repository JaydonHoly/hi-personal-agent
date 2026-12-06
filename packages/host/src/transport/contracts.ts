import {
  compileSchema, counterPattern, ProtocolError, uuidPattern, validateConnectionHealth, validateConnectionQuery, validateContextRequest,
} from '@personal-agent/protocol';
import type { HostMethod } from '@personal-agent/protocol';
import type { ExtensionCommand } from '../runtime/registry.js';
import type { BusinessCommand, BusinessInput } from '../runtime/model.js';

const string = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength });
export const id = { type: 'string', pattern: uuidPattern };
export const counter = { type: 'string', pattern: counterPattern, format: 'sqlite-counter' };
const date = { type: 'string', format: 'utc-millis' };
const nullableId = { anyOf: [id, { type: 'null' }] };
const literal = (...values: string[]) => ({ enum: values });
const array = (items: object, maxItems = 32) => ({ type: 'array', maxItems, items });
const number = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum });
const bool = { type: 'boolean' };
const openObject = { type: 'object' };
const obj = (properties: Record<string, object>, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false });
const requireValid = <T>(check: (input: unknown) => input is T) => (input: unknown): T => {
  if (!check(input)) throw new ProtocolError('BAD_REQUEST', 'Invalid request fields or values');
  return input;
};
const validate = <T>(schema: object) => requireValid(compileSchema<T>(schema));
function bounded<T>(check: (input: unknown) => T): (input: unknown) => T {
  return input => {
    const parsed = check(input);
    if (Buffer.byteLength(JSON.stringify(parsed)) > 48 * 1024) throw new ProtocolError('BAD_REQUEST', 'Payload exceeds the work frame budget');
    return parsed;
  };
}
const refs = array(obj({ kind: literal('input', 'event', 'task', 'artifact'), id, versionId: id }, ['kind', 'id']));
export const validateModelWrite = validate<{ baseURL: string; name: string; apiKey?: string; expectedRevision: string }>(
  obj({ baseURL: string(2048), name: string(256), apiKey: string(4096),
    expectedRevision: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, ['baseURL', 'name', 'expectedRevision']));
const command = { commandId: id };
const lease = { ...command, attemptId: id, leaseToken: string(256) };
const reconciliation = obj({ attemptId: lease.attemptId, leaseToken: lease.leaseToken });
const credentialRef = { type: 'string', pattern: '^[a-zA-Z0-9_.-]{1,100}$' };
const extensionId = { type: 'string', maxLength: 100, pattern: '^[a-z][a-z0-9-]*[.][a-z][a-z0-9-]*$' };
const dispatch = obj({ ...lease, operationId: id });
const route = obj({ connectorId: id, conversationRef: string(512), threadRef: string(512), replyToRef: string(512) },
  ['connectorId', 'conversationRef']);
const checkpointKey = { connectorId: id, streamKey: string(256) };
const receiptProperties = {
  connectorId: id, receiptKey: string(512), dispatchGeneration: counter, externalRef: string(512), externalSequence: counter,
  evidenceRef: string(2048), outcome: literal('SUCCEEDED', 'FAILED', 'WAITING_EXTERNAL', 'UNKNOWN', 'UNSUPPORTED'),
  effect: literal('NONE', 'APPLIED', 'PARTIAL', 'UNKNOWN'),
};
const receiptRequired = ['connectorId', 'receiptKey', 'evidenceRef'];
const report = obj({
  ...lease, checkpointVersionId: id, outcome: literal('CHECKPOINT', 'WAITING', 'SUCCEEDED', 'FAILED', 'CANCELLED'),
  outputVersionIds: array(id), result: {}, planRun: obj({ taskId: id, runId: id, revisionNo: counter }), wait: obj({
    reason: literal('USER', 'APPROVAL', 'EXTERNAL', 'RECONCILE', 'DEVICE', 'LIMIT', 'TIMER', 'RETRY'),
    wakeAt: date, deadlineAt: date, refId: id,
  }, ['reason']),
}, [...Object.keys(lease), 'outcome']);
const acceptance = obj({
  criteria: array(string(1024)), outputs: array(obj({ key: string(100), kind: literal('artifact', 'receipt', 'message'), required: bool })),
  reviewRequired: bool,
});
const revision = { objective: string(8192), inputRefs: refs, constraints: array(string(1024)), acceptance, sourceInputId: id };
const revisionRequired = ['objective', 'inputRefs', 'constraints', 'acceptance'];
const deviceCapability = obj({ capability: string(128), major: number(1, 1000) });
const deliveryEvidence = { oneOf: [
  obj({ kind: literal('accepted'), evidenceRef: string(2048), platformMessageId: string(512) }, ['kind', 'evidenceRef']),
  obj({ kind: literal('not-sent'), code: string(512), retryable: bool }),
  obj({ kind: literal('unknown'), reason: string(1024) }),
] };

export const validateInput = bounded(validate<BusinessInput>(obj({
  inputId: id, viewId: id, focus: obj({ scopeId: nullableId, focusSeq: counter }), text: string(16_384), refs,
  target: { anyOf: [{ type: 'null' }, obj({ scopeId: id, taskId: id, expectedVersion: counter }, ['scopeId'])] },
})));
export const validateCommand = bounded(validate<BusinessCommand>(obj(
  { ...command, type: string(80), targetId: id, expectedVersion: counter, args: openObject }, ['commandId', 'type', 'args'])));
export const validateView = validate<{ focusScopeId: string | null; focusSeq: string }>(obj({ focusScopeId: nullableId, focusSeq: counter }));
export const validateExtensionCommand = validate<ExtensionCommand>(obj({
  ...command, expectedVersion: counter, action: literal('INSTALL', 'ENABLE', 'DISABLE', 'UPGRADE', 'RETRY', 'UNINSTALL'),
  packageDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
}, ['commandId', 'expectedVersion', 'action']));
export const validateDispatchControl = validate<{ commandId: string; mode: 'PAUSE' | 'RESUME' }>(obj({ ...command, mode: literal('PAUSE', 'RESUME') }));
export const validatePair = validate<{ pairCode: string }>(obj({ pairCode: string(128) }));
export const validateCredentialWrite = validate<{ connectorId: string; extensionId: string; apiKey: string }>(obj({
  connectorId: id, extensionId, apiKey: string(4096),
}));
export const validateUpload = validate<{ commandId: string; size: number; sha256: string; mime: string }>(obj({
  ...command, size: number(0, 32 * 1024 * 1024), sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
  mime: { type: 'string', pattern: '^[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+$', maxLength: 128 },
}));
export const validatePublish = validate<{ commandId: string; artifactId?: string; title: string }>(
  obj({ ...command, artifactId: id, title: string(256) }, ['commandId', 'title']));

export const hostRequests = {
  'credential.read': validate(obj({ connectorId: id, credentialRef, attempt: reconciliation }, ['connectorId', 'credentialRef'])),
  'gateway.admit': bounded(validate(obj({ participantRef: string(512), sourceMessageKey: string(512), replyRoute: route, text: string(16_384), refs }))),
  'gateway.authorizeDispatch': validate(obj({ ...lease, operationId: id, connectorId: id }, [...Object.keys(lease), 'operationId'])),
  'gateway.reportDelivery': validate(obj({ ...command, operationId: id, dispatchGeneration: counter, receiptKey: string(512),
    evidence: deliveryEvidence, reconciliation }, ['commandId', 'operationId', 'dispatchGeneration', 'receiptKey', 'evidence'])),
  'gateway.checkpoint': validate(obj(checkpointKey)),
  'gateway.advanceCheckpoint': validate(obj({ ...checkpointKey, ...command, cursor: string(2048), expectedVersion: counter })),
  'work.claim': validate(obj(command)),
  'work.renew': validate(obj(lease)),
  'work.report': validate(report),
  'work.prepareOperation': validate(obj({ ...lease, connectorId: id, actionKind: string(128), params: {}, expectedResourceVersion: counter,
    operationSnapshot: { const: true } },
    [...Object.keys(lease), 'connectorId', 'actionKind', 'params'])),
  'work.authorizeDispatch': validate(dispatch),
  'work.receipt': validate(obj({ ...receiptProperties, ...command, operationId: id, reconciliation,
    notSent: obj({ dispatchAttempt: reconciliation }, []) }, [...receiptRequired, 'commandId', 'operationId'])),
  'turn.chunk': validate(obj({ ...lease, chunkSeq: counter, text: string(16_384) })),
  'context.read': requireValid(validateContextRequest),
  'connection.list': requireValid(validateConnectionQuery),
  'connection.report': bounded(requireValid(validateConnectionHealth)),
} satisfies Record<HostMethod, (payload: unknown) => unknown>;

export const validateIngress = validate<
  { kind: 'observations'; observations: { sourceKey: string; occurredAt: string; payloadRef: string }[] } |
  { kind: 'receipt'; operationId?: string; receiptKey: string; externalRef?: string; externalSequence?: string;
    dispatchGeneration?: string; evidenceRef: string; outcome?: 'SUCCEEDED' | 'FAILED' | 'WAITING_EXTERNAL' | 'UNKNOWN' | 'UNSUPPORTED';
    effect?: 'NONE' | 'APPLIED' | 'PARTIAL' | 'UNKNOWN' }
>({ oneOf: [
  obj({ kind: literal('observations'), observations: array(obj({ sourceKey: string(512), occurredAt: date, payloadRef: string(2048) })) }),
  obj({ ...receiptProperties, kind: literal('receipt'), operationId: id }, ['kind', 'receiptKey', 'evidenceRef']),
] });

const empty = validate(obj({}));
const title = validate(obj({ title: string(256) }));
const scope = validate(obj({ scopeId: id, taskId: id, workspaceId: id }, ['scopeId']));
const runId = validate(obj({ runId: id }));
const approval = validate(obj({ operationId: id, paramsDigest: { type: 'string', pattern: '^[0-9a-f]{64}$' } }));
export const commandArgs: Record<string, (input: unknown) => unknown> = Object.assign(Object.create(null), {
  'input.resolve': scope, 'input.link': scope,
  'turn.stop': empty, 'conversation.rename': title, 'conversation.delete': empty,
  'task.create': validate(obj({ ...revision, title: string(256), relatedEventId: id }, [...revisionRequired, 'title'])),
  'task.revise': validate(obj(revision, revisionRequired)), 'task.pause': runId, 'task.resume': runId, 'task.cancel': runId,
  'task.rerun': validate(obj({ revisionNo: counter })), 'task.rename': title, 'task.archive': empty, 'task.unarchive': empty,
  'task.accept': validate(obj({ runId: id, artifactVersionIds: array(id) })),
  'event.read': empty, 'event.dismiss': empty, 'approval.approve': approval, 'approval.reject': approval,
  'grant.put': validate(obj({ connectorId: id, resourceScope: string(6400), actions: array(string(128)),
    limits: obj({ maxDispatches: number(1, 1_000_000) }, []), expiresAt: date })),
  'grant.revoke': empty,
  'connector.put': validate(obj({ kind: string(100), settings: openObject, credentialRef }, ['kind', 'settings'])),
  'device.register': validate(obj({ kind: literal('client', 'worker'), label: string(128), capabilities: array(deviceCapability) })),
  'device.revoke': empty,
});

export const outcomeContracts = {
  resolver: bounded(validate({ oneOf: [
    obj({ kind: literal('chat', 'needs_target') }), obj({ kind: literal('scope'), scopeId: id }),
    obj({ kind: literal('task'), title: string(256), objective: string(8192), inputRefs: refs, constraints: array(string(1024)), acceptance }),
  ] })),
  reply: bounded(validate(obj({ text: string(32_768), artifactVersionIds: array(id) }))),
  plan: bounded(validate(obj({ steps: array(obj({
    key: string(100), capability: string(128), major: number(1, 1000), action: string(128), connectorId: id,
    resourceKey: string(512), params: {}, dependsOn: array(string(100)), outputKeys: array(string(100)),
    required: bool, retryLimit: number(1, 8),
  }, ['key', 'capability', 'major', 'action', 'dependsOn', 'outputKeys', 'required', 'retryLimit'])) }))),
};
