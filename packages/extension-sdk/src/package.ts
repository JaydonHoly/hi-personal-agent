import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { checkExtensionManifest, ProtocolError, type Manifest } from '@personal-agent/protocol';

export async function resolvePackageEntry(directory: string, file: string): Promise<string> {
  const root = await realpath(directory);
  const inside = (path: string) => {
    const name = relative(root, path);
    return name && name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name);
  };
  const path = resolve(root, file);
  if (isAbsolute(file) || process.platform === 'win32' && file.includes(':') || !inside(path)) {
    throw new ProtocolError('BAD_REQUEST', 'Entrypoint is outside the installed files');
  }
  const physical = await realpath(path);
  if (!inside(physical) || !(await stat(physical)).isFile()) {
    throw new ProtocolError('BAD_REQUEST', 'Entrypoint is outside the installed files');
  }
  return physical;
}

export async function readExtensionManifest(directory: string): Promise<Manifest> {
  let input: unknown;
  try {
    const path = await resolvePackageEntry(directory, 'manifest.json');
    if ((await stat(path)).size > 64 * 1024) throw new Error();
    input = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new ProtocolError('BAD_REQUEST', 'Manifest must be a valid package-local JSON file of at most 64 KiB');
  }
  const manifest = checkExtensionManifest(input);
  const skillFiles = manifest.contributes?.skills?.flatMap(skill => typeof skill !== 'string' && skill.entry ? [skill.entry] : []) ?? [];
  for (const file of [...Object.values(manifest.entrypoints ?? {}), ...skillFiles]) {
    try {
      await resolvePackageEntry(directory, file);
    } catch {
      throw new ProtocolError('BAD_REQUEST', `Entrypoint is unavailable inside the installed files: ${file}`);
    }
  }
  return manifest;
}
