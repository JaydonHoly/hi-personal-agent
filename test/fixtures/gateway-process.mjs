import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHostClient } from '../../packages/extension-sdk/dist/index.js';
import { protocolMajor, validateManifest } from '../../packages/protocol/dist/index.js';

const manifestUrl = new URL('./gateway-channel/manifest.json', import.meta.url);
const manifest = JSON.parse(readFileSync(manifestUrl, 'utf8'));
assert.ok(validateManifest(manifest));
assert.equal(manifest.runtime, 'process');
assert.ok(manifest.protocol.includes(protocolMajor));

const entry = new URL(manifest.entrypoints.backend, manifestUrl);
const { default: extension, fixtureTransport, fixtureSignal } = await import(entry);
assert.deepEqual(extension.provides, manifest.provides);
await extension.start({ host: createHostClient(fixtureTransport), signal: fixtureSignal, unavailableOptional: [] });
