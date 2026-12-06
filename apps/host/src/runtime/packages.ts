import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';
import semver from 'semver';
import { protocolMajor, sdkVersion, validateManifest } from '@personal-agent/protocol';
import { guard } from '../storage/store.js';
import type { ExtensionPackage } from './model.js';

async function packageFiles(directory: string, base = ''): Promise<string[]> {
  const items = await readdir(resolve(directory, base), { withFileTypes: true });
  const files: string[] = [];
  for (const item of items) {
    const relative = base ? `${base}/${item.name}` : item.name;
    if (item.isDirectory()) files.push(...await packageFiles(directory, relative));
    else {
      guard(item.isFile(), 'BAD_REQUEST', 'Extension package requires regular files');
      files.push(relative);
    }
  }
  return files.sort();
}

export async function packageDigest(directory: string): Promise<string> {
  const hash = createHash('sha256');
  const files = await packageFiles(directory);
  guard(files.length <= 2048, 'BAD_REQUEST', 'Extension package contains too many files');
  let bytes = 0;
  for (const file of files) {
    hash.update(JSON.stringify(file));
    const content = createHash('sha256');
    for await (const part of createReadStream(resolve(directory, file))) {
      bytes += (part as Buffer).length;
      guard(bytes <= 64 * 1024 * 1024, 'BAD_REQUEST', 'Extension package exceeds the staged size bound');
      content.update(part as Buffer);
    }
    hash.update(content.digest());
  }
  return hash.digest('hex');
}

export async function loadPackage(expectedDigest: string, directories: Readonly<Record<string, string>>): Promise<ExtensionPackage> {
  const candidate = Object.hasOwn(directories, expectedDigest) ? directories[expectedDigest] : undefined;
  guard(candidate && isAbsolute(candidate), 'FORBIDDEN', 'Package digest is not approved in local configuration');
  const directory = await realpath(candidate);
  guard(await packageDigest(directory) === expectedDigest, 'FORBIDDEN', 'Package content does not match its approved digest');
  const manifestPath = resolve(directory, 'manifest.json');
  guard((await stat(manifestPath)).size <= 64 * 1024, 'BAD_REQUEST', 'Manifest exceeds the size bound');
  let manifest: unknown;
  try { manifest = JSON.parse(await readFile(manifestPath, 'utf8')); }
  catch { guard(false, 'BAD_REQUEST', 'Manifest is not valid JSON'); }
  guard(validateManifest(manifest) && semver.valid(manifest.version) && semver.validRange(manifest.sdkRange),
    'BAD_REQUEST', 'Manifest does not match a supported schema');
  guard(manifest.protocol.includes(protocolMajor) && semver.satisfies(sdkVersion, manifest.sdkRange),
    'UNSUPPORTED_CAPABILITY', 'Extension protocol or SDK version is incompatible');
  guard(manifest.runtime !== 'transactional', 'FORBIDDEN', 'Transactional extensions are compiled into the authority');
  const names = manifest.provides.map(item => `${item.capability}@${item.major}`);
  guard(new Set(names).size === names.length, 'BAD_REQUEST', 'Manifest has duplicate capability contracts');
  guard(manifest.provides.every(item => !item.capability.startsWith('gateway.delivery.')), 'BAD_REQUEST',
    'Connector-specific delivery bindings are derived by the host');
  const entry = manifest.entrypoints?.backend;
  if (manifest.runtime === 'process') guard(entry, 'BAD_REQUEST', 'Process extension requires a backend entry');
  for (const file of Object.values(manifest.entrypoints ?? {})) {
    const path = resolve(directory, file);
    guard(!isAbsolute(file) && path.startsWith(directory + sep) && (await stat(path)).isFile(), 'BAD_REQUEST', 'Entrypoint is outside the installed files');
  }
  return { digest: expectedDigest, manifest, entry: entry && resolve(directory, entry) };
}
