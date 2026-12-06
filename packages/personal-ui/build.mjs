import { cp, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join } from 'node:path';

const root = new URL('./dist/', import.meta.url);
const entries = ['@personal-agent/client-sdk', '@personal-agent/client-sdk/http'];
const resolved = entries.map(entry => fileURLToPath(import.meta.resolve(entry)));
await cp(dirname(resolved[0]), new URL('sdk/', root), {
  recursive: true,
  filter: path => !basename(path).includes('.') || path.endsWith('.js'),
});
const imports = Object.fromEntries(entries.map((entry, i) => [entry, '/sdk/' + basename(resolved[i])]));
for (const file of ['index.html', 'model-settings.html']) {
  const html = await readFile(new URL('./src/' + file, import.meta.url), 'utf8');
  await writeFile(new URL(file, root), html.replace('<!-- SDK_IMPORT_MAP -->', JSON.stringify({ imports })));
}
await cp(new URL('./src/style.css', import.meta.url), join(fileURLToPath(root), 'style.css'));
