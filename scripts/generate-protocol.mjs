import { readFile, writeFile } from 'node:fs/promises';
import { compile } from 'json-schema-to-typescript';

const packages = new URL('../packages/protocol/', import.meta.url);
const schemas = ['envelope', 'manifest'];
const types = await Promise.all(schemas.map(async name => {
  const schema = JSON.parse(await readFile(new URL(`schema/${name}.json`, packages), 'utf8'));
  return compile(schema, name, { bannerComment: '', unreachableDefinitions: true });
}));
await writeFile(new URL('src/generated.ts', packages), types.join('\n'));
