#!/usr/bin/env node
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkExtensionManifest, protocolMajor, sdkVersion } from '@personal-agent/protocol';
import { readExtensionManifest } from './package.js';

const [action, directory, id, ...rest] = process.argv.slice(2);

try {
  if (action === 'init' && directory && id && !rest.length) {
    const manifest = checkExtensionManifest({
      manifestVersion: 1, id, version: '1.0.0', description: 'Describe this extension in one line.',
      runtime: 'process', protocol: [protocolMajor], sdkRange: `^${sdkVersion}`,
      provides: [], requires: [], permissions: [], limits: { maxConcurrent: 1, maxQueueItems: 8 },
      entrypoints: { backend: 'index.mjs' },
    });
    await mkdir(directory, { recursive: true });
    if ((await readdir(directory)).length) throw new Error('The extension directory must be empty');
    const files = {
      'manifest.json': manifest,
      'package.json': { name: id, version: manifest.version, private: true, type: 'module',
        dependencies: { '@personal-agent/extension-sdk': manifest.sdkRange } },
    };
    for (const [file, value] of Object.entries(files)) {
      await writeFile(join(directory, file), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
    }
    await writeFile(join(directory, 'index.mjs'), `import { defineExtension } from '@personal-agent/extension-sdk';

export default defineExtension({
  provides: [],
  start() {},
});
`, { flag: 'wx' });
    await writeFile(join(directory, 'README.md'), `# ${id}\n\nDescribe its setup, permissions and usage.\n`, { flag: 'wx' });
  } else if (action !== 'validate' || !directory || id) {
    throw new Error('Usage: personal-agent-extension init <empty-directory> <publisher.name> | validate <directory>');
  }
  const manifest = await readExtensionManifest(directory);
  console.log(`${manifest.id}@${manifest.version}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
