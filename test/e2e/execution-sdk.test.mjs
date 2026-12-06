import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('the execution SDK archive installs and runs in an independent caller', { timeout: 35_000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pa-execution-sdk-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { ...process.env, npm_config_cache: join(cwd, 'npm-cache'), npm_config_pack_destination: cwd };
  const [archive] = JSON.parse(execSync('npm pack --offline --ignore-scripts --json', { env, encoding: 'utf8',
    cwd: fileURLToPath(new URL('../../packages/execution-sdk/', import.meta.url)), windowsHide: true }));
  assert(archive.files.some(file => file.path === 'dist/index.js'));
  assert(archive.files.some(file => file.path === 'dist/index.d.ts'));
  const sdk = '@personal-agent/execution-sdk';
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ type: 'module', private: true, dependencies: { [sdk]: 'file:./' + archive.filename } }));
  execSync('npm install --offline --ignore-scripts --no-audit --no-fund', { cwd, env, windowsHide: true });
  await copyFile(new URL('../fixtures/execution-sdk-caller.mjs', import.meta.url), join(cwd, 'caller.mjs'));
  execFileSync(process.execPath, ['caller.mjs'], { cwd, windowsHide: true });

  await writeFile(join(cwd, 'types.ts'), `
    import { createExecution, decideReceipt, decideWorkerLoss, validatePlan } from '${sdk}';
    import type { Execution, ExecutionPort, ExecutionPlan, ReceiptFacts, WorkerLossFacts } from '${sdk}';
    export async function use(port: ExecutionPort<{ payload: string }>, plan: ExecutionPlan,
      loss: WorkerLossFacts, facts: ReceiptFacts) {
      const execution: Execution<{ payload: string }> = createExecution(port);
      const claim = await execution.claim({ commandId: 'claim' });
      if (claim.kind === 'confirmed' && claim.value) claim.value.spec.payload.toUpperCase();
      return [await execution.submit({ commandId: 'submit', plan }), validatePlan(plan, new Set<string>()),
        decideWorkerLoss(loss), decideReceipt(facts)];
    }
  `);
  const extensionApi = fileURLToPath(new URL('../../packages/extension-sdk/dist/index.js', import.meta.url)).replaceAll('\\', '/');
  await writeFile(join(cwd, 'extension-types.ts'), `
    import { defineExtension } from ${JSON.stringify(extensionApi)};
    import type { ExtensionContext } from ${JSON.stringify(extensionApi)};
    export function legacy(host: ExtensionContext['host'], signal: AbortSignal): ExtensionContext {
      return { host, signal, unavailableOptional: [] };
    }
    export const worker = defineExtension({
      provides: [],
      async start({ execution, signal }) { await execution?.().claim({ commandId: 'ipc' }, signal); }
    });
  `);
  const tsc = fileURLToPath(new URL('../../node_modules/typescript/bin/tsc', import.meta.url));
  const strict = [tsc, '--strict', '--exactOptionalPropertyTypes', '--noEmit', '--module', 'nodenext', '--target', 'es2023'];
  const options = { cwd, windowsHide: true, stdio: 'inherit' };
  execFileSync(process.execPath, [...strict, 'types.ts'], options);
  const nodeTypes = fileURLToPath(new URL('../../node_modules/@types/', import.meta.url));
  execFileSync(process.execPath, [...strict, '--typeRoots', nodeTypes, '--types', 'node', 'extension-types.ts'], options);
});
