import { createRequire } from 'node:module';
import type { AnySchema, ValidateFunction } from 'ajv';
import semver from 'semver';
import type { Envelope, Manifest } from './generated.js';
import type { ConnectionHealth, ConnectionQuery, ContextRequest, UiTarget } from './ports.js';

export type { Envelope, Manifest, Capability, SkillReference, UiContribution, UiSlot } from './generated.js';
export * from './ports.js';
export { FrameReader, encodeFrame } from './framing.js';

const require = createRequire(import.meta.url);
const Ajv2020 = require('ajv/dist/2020').default as typeof import('ajv').Ajv;
const schemaValidator = new Ajv2020({ strict: true });
const toolSchemaDialect = 'https://json-schema.org/draft/2020-12/schema';
const validateToolInputSchema = schemaValidator.getSchema(toolSchemaDialect)!;
schemaValidator.addFormat('sqlite-counter', value => /^[0-9]{1,19}$/.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n);
schemaValidator.addFormat('utc-millis', value => (
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19)
));
export const validateEnvelope = schemaValidator.compile<Envelope>(require('../schema/envelope.json'));
export const validateManifest = schemaValidator.compile<Manifest>(require('../schema/manifest.json'));
export const compileSchema = <T = unknown>(schema: AnySchema): ValidateFunction<T> => schemaValidator.compile<T>(schema);

export const protocolMajor = 1;
export const sdkVersion = '1.1.0';
const supportedSdkVersions = ['1.0.0', sdkVersion];
export const maxFrameBytes = 64 * 1024;
export const maxToolDirectoryBytes = 12 * 1024;
export const hostCapability = 'host.runtime';
export const uuidPattern = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
export const counterPattern = '^(0|[1-9][0-9]{0,18})$';
const wireId = { type: 'string', pattern: uuidPattern };
const wireCounter = { type: 'string', pattern: counterPattern, format: 'sqlite-counter' };
export const validateUiTarget = compileSchema<UiTarget>({
  type: 'object', additionalProperties: false, required: ['slot', 'objectId', 'version'],
  oneOf: [
    { properties: { slot: { const: 'artifact.preview' }, version: { type: 'string', pattern: uuidPattern } } },
    { properties: { slot: { const: 'task.detail' }, version: wireCounter } },
  ],
  properties: { slot: { type: 'string' }, objectId: wireId, version: { type: 'string' } },
});
const connectionHealthShape = compileSchema<ConnectionHealth>({
  type: 'object', additionalProperties: false, required: ['connectorId', 'version', 'status'],
  properties: {
    connectorId: wireId, version: wireCounter, status: { enum: ['READY', 'UNAVAILABLE'] },
    tools: {
      type: 'array', maxItems: 32,
      items: {
        type: 'object', additionalProperties: false, required: ['action', 'inputSchema'],
        properties: {
          action: { type: 'string', minLength: 1, maxLength: 128 },
          description: { type: 'string', maxLength: 512 },
          inputSchema: { type: 'object', required: ['type'], properties: { type: { const: 'object' } } },
        },
      },
    },
  },
});
export function validateConnectionHealth(input: unknown): input is ConnectionHealth {
  if (!connectionHealthShape(input)) return false;
  return input.tools?.every(tool => {
    if (Buffer.byteLength(JSON.stringify(tool)) > maxToolDirectoryBytes - 256) return false;
    const dialect = tool.inputSchema.$schema;
    if (dialect !== undefined && dialect !== toolSchemaDialect && dialect !== toolSchemaDialect + '#') return false;
    try {
      return validateToolInputSchema(tool.inputSchema);
    } catch {
      return false;
    }
  }) ?? true;
}
export const validateConnectionQuery = compileSchema<ConnectionQuery>({
  type: 'object', additionalProperties: false, properties: { after: wireId },
});
export const validateContextRequest = compileSchema<ContextRequest>({
  type: 'object', additionalProperties: false, required: ['attemptId', 'leaseToken'],
  properties: {
    attemptId: wireId,
    leaseToken: { type: 'string', minLength: 1, maxLength: 256 },
    extensionId: { type: 'string', maxLength: 100, pattern: '^[a-z][a-z0-9-]*[.][a-z][a-z0-9-]*$' },
    skill: {
      type: 'object', additionalProperties: false, required: ['id', 'version'],
      properties: { id: { type: 'string', minLength: 1, maxLength: 64 }, version: { type: 'string', minLength: 1, maxLength: 100 } },
    },
  },
});

export class ProtocolError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly currentVersion?: string,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export function checkExtensionManifest(input: unknown): Manifest {
  if (!validateManifest(input) || !semver.valid(input.version) || !semver.validRange(input.sdkRange) ||
    input.contributes?.skills?.some(skill => typeof skill !== 'string' && !semver.valid(skill.version))) {
    throw new ProtocolError('BAD_REQUEST', 'Manifest does not match a supported schema');
  }
  if (!input.protocol.includes(protocolMajor) || !supportedSdkVersions.some(version => semver.satisfies(version, input.sdkRange))) {
    throw new ProtocolError('UNSUPPORTED_CAPABILITY', 'Extension protocol or SDK version is incompatible');
  }
  if (input.runtime === 'transactional') throw new ProtocolError('FORBIDDEN', 'Transactional extensions are compiled into the authority');
  const names = input.provides.map(item => `${item.capability}@${item.major}`);
  if (new Set(names).size !== names.length || input.provides.some(item => item.capability.startsWith('gateway.delivery.'))) {
    throw new ProtocolError('BAD_REQUEST', 'Manifest has duplicate or host-derived capability contracts');
  }
  if (input.runtime === 'process' && !input.entrypoints?.backend) {
    throw new ProtocolError('BAD_REQUEST', 'Process extension requires a backend entry');
  }
  const ui = input.contributes?.ui ?? [];
  if (ui.length && (!input.permissions.includes('ui.mount') || !input.entrypoints?.browser?.endsWith('.html') ||
    new Set(ui.map(item => item.id)).size !== ui.length)) {
    throw new ProtocolError('BAD_REQUEST', 'UI contributions require distinct IDs, ui.mount and a browser HTML entry');
  }
  return input;
}
