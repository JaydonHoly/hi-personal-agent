import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { ContributionContext, SkillInfo } from '@personal-agent/protocol';
import { readExtensionManifest, resolvePackageEntry } from '@personal-agent/extension-sdk/package';
import { guard } from '../storage/store.js';
import type { ExtensionPackage } from './model.js';

const require = createRequire(import.meta.url);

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
  const manifest = await readExtensionManifest(directory);
  return { digest: expectedDigest, manifest, directory, entry: manifest.entrypoints?.backend && resolve(directory, manifest.entrypoints.backend) };
}

export async function readPackageText(directory: string, file: string, maxBytes: number): Promise<string> {
  const path = await resolvePackageEntry(directory, file);
  guard((await stat(path)).size <= maxBytes, 'BAD_REQUEST', 'Contribution source exceeds its size bound');
  return readFile(path, 'utf8');
}

export async function loadSkill({ file, digest, ...info }: SkillInfo & { file: string; digest?: string },
  directories: Readonly<Record<string, string>>): Promise<ContributionContext['selectedSkill']> {
  try {
    const entry = digest ? await resolvePackageEntry((await loadPackage(digest, directories)).directory, file) :
      require.resolve('@personal-agent/builtin/skills/extension-creator/SKILL.md');
    if ((await stat(entry)).size > 16 * 1024) return;
    const markdown = await readFile(entry, 'utf8');
    if (Buffer.byteLength(JSON.stringify(markdown)) <= 16 * 1024) return { ...info, markdown, directory: dirname(entry) };
  } catch { /* An unavailable optional resource cannot block the remaining context. */ }
}
