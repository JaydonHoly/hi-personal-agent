import { createRequire } from 'node:module';
import type { AnySchema, ValidateFunction } from 'ajv';
import type { Envelope, Manifest } from './generated.js';

export type { Envelope, Manifest, Capability } from './generated.js';
export * from './ports.js';
export { FrameReader, encodeFrame } from './framing.js';

const require = createRequire(import.meta.url);
const Ajv2020 = require('ajv/dist/2020').default as typeof import('ajv').Ajv;
const schemaValidator = new Ajv2020({ strict: true });
schemaValidator.addFormat('sqlite-counter', value => /^[0-9]{1,19}$/.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n);
schemaValidator.addFormat('utc-millis', value => (
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19)
));
export const validateEnvelope = schemaValidator.compile<Envelope>(require('../schema/envelope.json'));
export const validateManifest = schemaValidator.compile<Manifest>(require('../schema/manifest.json'));
export const compileSchema = <T = unknown>(schema: AnySchema): ValidateFunction<T> => schemaValidator.compile<T>(schema);

export const protocolMajor = 1;
export const sdkVersion = '1.0.0';
export const maxFrameBytes = 64 * 1024;
export const hostCapability = 'host.runtime';
export const uuidPattern = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
export const counterPattern = '^(0|[1-9][0-9]{0,18})$';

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
