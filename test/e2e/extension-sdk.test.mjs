import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { eventually, fixture, lease } from '../fixtures/host.mjs';

const manifest = (name, extra = {}) => ({
  manifestVersion: 1, id: `fixture.${name}`, version: '1.0.0', description: 'Local extension acceptance fixture.',
  runtime: 'declarative', protocol: [1], sdkRange: '^1.0.0', provides: [], requires: [], permissions: [],
  limits: { maxConcurrent: 2, maxQueueItems: 8 }, ...extra,
});
const taskArgs = title => ({
  title, objective: 'Exercise the registered tool', inputRefs: [], constraints: [],
  acceptance: { criteria: [], outputs: [], reviewRequired: false },
});
const grant = (f, connectorId, resourceScope, actions) => f.command('grant.put', {
  connectorId, resourceScope, actions, limits: {}, expiresAt: new Date(Date.now() + 60_000).toISOString(),
});
const revoke = (f, { targetId, version }) => f.command('grant.revoke', {}, { targetId, expectedVersion: version });

test('declarative contributions use approved packages and lose mounts on revoke, version change or disable', { timeout: 20_000 }, async t => {
  const connectorId = randomUUID();
  const name = 'fixture.task-panel';
  const packageManifest = manifest('task-panel', {
    requires: [{ capability: 'fixture.optional', major: 1, optional: true }],
    contributes: { ui: [
      { id: 'summary', slot: 'task.detail', grantConnectorId: connectorId },
      { id: 'preview', slot: 'artifact.preview', grantConnectorId: connectorId },
    ] },
    permissions: ['ui.mount'], entrypoints: { browser: 'panel.html' },
  });
  const f = await fixture(t, { extensions: false, extensionPackages: [
    { manifest: packageManifest, files: { 'panel.html': '<main>Local task panel</main>', 'README.md': '# Local task panel' } },
    { manifest: manifest('empty', { description: undefined, sdkRange: '1.0.0' }), files: {} },
    { manifest: manifest('legacy', { sdkRange: '1.0.0', entrypoints: { backend: 'old.mjs' } }), files: { 'old.mjs': '' } },
  ] });
  const panel = await f.activate(name);
  assert.equal((await f.activate('fixture.empty')).state, 'ACTIVE');
  const legacyDir = join(f.directory, 'fixture.legacy');
  const legacyDigest = Object.keys(f.config.packages).find(digest => f.config.packages[digest] === legacyDir);
  const legacy = await f.extensionCommand('fixture.legacy', 'INSTALL', '0', legacyDigest);
  assert.equal(legacy.state, 'DISABLED');
  assert.equal((await f.runtime('/health')).data.runningInstances, 0);
  assert.equal((await f.runtime('/extensions')).data.items.find(item => item.id === name).manifest.description, packageManifest.description);
  assert.deepEqual((await f.runtime('/extensions?q=ACCEPTANCE')).data.items.map(item => item.id), ['fixture.legacy', name]);
  assert.deepEqual((await f.runtime(`/extensions/${name}/readme`)).data,
    { extensionId: name, packageVersion: '1.0.0', markdown: '# Local task panel' });
  assert.equal((await f.runtime('/extensions/fixture.empty/readme')).status, 404);

  const { status, data: task } = await f.command('task.create', taskArgs('Local task'));
  assert.equal(status, 200);
  const target = { slot: 'task.detail', objectId: task.targetId, version: task.version };
  const mounts = (fields = target) => f.api('/ui-contributions?' + new URLSearchParams(fields));
  assert.deepEqual((await mounts()).data.items, []);
  assert.equal((await mounts({ ...target, slot: 'unknown' })).status, 400);
  assert.equal((await mounts({ ...target, slot: 'artifact.preview' })).status, 400);
  assert.equal((await grant(f, connectorId, task.targetId, ['ui.mount:fixture.other'])).status, 200);
  assert.deepEqual((await mounts()).data.items, []);
  const permission = await grant(f, connectorId, task.targetId, [`ui.mount:${name}`]);
  assert.equal(permission.status, 200);
  const queryMount = async fields => {
    const [mount] = (await mounts(fields)).data.items;
    assert.ok(mount);
    return { mount, path: mount.src.slice(mount.src.indexOf('/ui-contributions/')) };
  };
  const first = await queryMount();
  assert.deepEqual(first.mount, { ...target, contributionId: 'summary', extensionId: name, generation: panel.generation,
    expiresAt: first.mount.expiresAt, src: first.mount.src });
  assert.ok(Date.parse(first.mount.expiresAt) > Date.now());
  const content = await f.api(first.path);
  assert.equal(content.status, 200);
  assert.match(content.headers.get('content-security-policy'), /^sandbox; default-src 'none'/);
  assert.match(content.data.toString('utf8'), /Local task panel/);
  assert.equal((await f.api(first.path, { headers: { cookie: 'pa_session=bad' } })).status, 401);
  assert.equal((await revoke(f, permission.data)).status, 200);
  assert.deepEqual((await mounts()).data.items, []);
  assert.equal((await f.api(first.path)).status, 404);
  assert.equal((await grant(f, connectorId, task.targetId, [`ui.mount:${name}`])).status, 200);

  const file = Buffer.from('local artifact');
  const upload = await f.api('/uploads', { method: 'POST', payload: { commandId: randomUUID(), size: file.length,
    sha256: createHash('sha256').update(file).digest('hex'), mime: 'text/plain' } });
  assert.equal(upload.status, 200);
  const uploadPath = `/uploads/${upload.data.uploadId}`;
  assert.equal((await f.api(uploadPath + '/content', { method: 'PUT', binary: file })).status, 204);
  const published = await f.api(uploadPath + '/publish', { method: 'POST', payload: { commandId: randomUUID(), title: 'Test artifact' } });
  assert.equal(published.status, 200);
  const artifact = { slot: 'artifact.preview', objectId: published.data.artifactId, version: published.data.versionId };
  assert.equal((await mounts({ ...artifact, objectId: task.targetId })).status, 404);
  assert.deepEqual((await mounts(artifact)).data.items, []);
  assert.equal((await grant(f, connectorId, artifact.objectId, [`ui.mount:${name}`])).status, 200);
  assert.equal((await queryMount(artifact)).mount.contributionId, 'preview');

  const renamed = await f.command('task.rename', { title: 'Generic detail remains' }, { targetId: task.targetId, expectedVersion: task.version });
  assert.equal(renamed.status, 200);
  assert.equal((await f.api(first.path)).status, 409);
  const latest = { ...target, version: renamed.data.version };
  const second = await queryMount(latest);
  await writeFile(join(f.directory, name, 'panel.html'), '<main>Changed after approval</main>');
  assert.equal((await f.api(second.path)).status, 503);
  const state = (await f.api('/workbench')).data;
  const changes = await f.api(`/changes?after=${state.streamEpoch}:${state.asOfSeq}`, { signal: AbortSignal.timeout(4000) });
  const reader = changes.body.getReader();
  await f.extensionCommand(name, 'DISABLE', panel.version);
  try {
    let received = '';
    while (!received.includes('"kind":"extension-contributions"')) {
      const next = await reader.read();
      assert.equal(next.done, false);
      received += Buffer.from(next.value).toString('utf8');
    }
    assert.match(received, /"kind":"access.changed"/);
  } finally {
    await reader.cancel();
  }
  await f.ready(name, 'DISABLED');
  assert.deepEqual((await mounts(latest)).data.items, []);
  assert.equal((await f.api(second.path)).status, 404);
  assert.equal((await f.api(`/tasks/${task.targetId}/runs`)).data.task.title, 'Generic detail remains');
  assert.equal((await f.ready('fixture.empty', 'ACTIVE')).state, 'ACTIVE');
});

test('a managed SDK extension assembles scoped resources and uses the original operation through connection loss', {
  skip: process.platform !== 'win32', timeout: 35_000,
}, async t => {
  const sdk = new URL('../../packages/extension-sdk/dist/index.js', import.meta.url);
  const connectorId = randomUUID();
  const capabilities = ['agent.plan', 'fixture.tool'].map(capability => ({ capability, major: 1, schema: `${capability}@1` }));
  const f = await fixture(t, { extensions: false, limits: { leaseMs: 12_000 }, extensionPackages: [
    {
      manifest: manifest('sdk', {
        sdkRange: '^1.1.0', limits: { maxConcurrent: 1, maxQueueItems: 8 },
        runtime: 'process', provides: capabilities, entrypoints: { backend: 'entry.mjs' },
        requires: [{ capability: 'fixture.optional', major: 1, optional: true }],
        permissions: ['connector.connect', 'credential.use', 'context.read', 'work.claim', 'work.report', 'tool.invoke.authorized', 'operation.report'],
        contributes: { mcpConnections: [connectorId], contextBindings: ['scope.history'],
          skills: [{ id: 'ind-bridge', version: '2.1.0' }, { id: 'ind-bridge', version: '9.0.0' }] },
      }),
      files: {
        'controlled-extension.mjs': await readFile(new URL('../fixtures/controlled-extension.mjs', import.meta.url)),
        'entry.mjs': `import { defineExtension } from ${JSON.stringify(sdk.href)};
          import { writeFile } from 'node:fs/promises';
          import extension from './controlled-extension.mjs';
          let receiptOnStop;
          let probeShutdown;
          export default defineExtension({
            ...extension,
            start(context) {
              if (context.unavailableOptional.join() !== 'fixture.optional') throw new Error('Optional capability mismatch');
              const host = { ...context.host, fixture: {
                onStop(receipt) { receiptOnStop = () => context.host.work.receipt(receipt); return true; },
                probeShutdown() {
                  probeShutdown = async () => {
                    const result = await context.host.work.claim().then(() => 'ALLOWED', error => error.code);
                    await writeFile(new URL('../shutdown-probe.txt', import.meta.url), result);
                  };
                  return true;
                },
              } };
              return extension.start({ ...context, host });
            },
            async stop() { await receiptOnStop?.(); await probeShutdown?.(); },
          });`,
      },
    },
    {
      manifest: manifest('ind-bridge', { version: '2.1.0', contributes: {
        skills: [{ id: 'ind-bridge', version: '2.1.0', entry: 'ind-bridge/SKILL.md' }],
      } }),
      files: { 'ind-bridge/SKILL.md': '[Local fixture for the upstream Skill](references/adapter.md)',
        'ind-bridge/references/adapter.md': 'Local adapter guide' },
    },
    ...Array.from({ length: 7 }, (_, index) => ({
      manifest: manifest(`idle-${index}`, { runtime: 'process', entrypoints: { backend: 'idle.mjs' },
        limits: { maxConcurrent: 1, maxQueueItems: 1, memoryMiB: 128 } }),
      files: { 'idle.mjs': 'export default { provides: [], start() {} };' },
    })),
  ] });
  const worker = 'fixture.sdk';
  const adapter = await f.activate(worker);
  await Promise.all(Array.from({ length: 7 }, (_, index) => f.activate(`fixture.idle-${index}`)));
  assert.equal((await f.runtime('/health')).data.runningInstances, 8);
  const skillPackage = await f.activate('fixture.ind-bridge');
  const action = (port, method, input) => f.action(worker, port, method, input);
  const claim = () => action('work', 'claim', randomUUID());
  const credentialRef = 'fixture-tool-connection';
  assert.equal((await f.runtime(`/config/credentials/${credentialRef}`, { method: 'PUT', payload: {
    connectorId, extensionId: worker, apiKey: 'fixture-local-tool-key-0000',
  } })).status, 200);
  const settings = { capability: 'fixture.tool', major: 1, serviceUrl: 'http://127.0.0.1/local-tool' };
  const { status, data: connection } = await f.command('connector.put', { kind: 'mcp', settings, credentialRef });
  assert.equal(status, 200);
  assert.equal(connection.targetId, connectorId);
  const assignedConnection = async () => (await action('connections', 'list', {})).items[0];
  let assigned = await assignedConnection();
  assert.deepEqual(assigned, { connectorId, capability: 'fixture.tool', major: 1, version: connection.version, settings, credentialRef });
  const tool = { action: 'tool.run', description: 'Run the local tool', inputSchema: {
    type: 'object', properties: { text: { type: 'string' } }, required: ['text'],
  } };
  const mcpHealth = async () => (await f.api('/capabilities')).data.mcpConnections[0].status;
  const reportConnection = (status, tools = status === 'READY' ? [tool] : undefined) => action('connections', 'report',
    { connectorId: assigned.connectorId, version: assigned.version, status, tools });
  assert.equal(await mcpHealth(), 'UNAVAILABLE');
  assert.deepEqual(await action('credentials', 'read', { connectorId: randomUUID(), credentialRef }), { error: 'FORBIDDEN' });
  assert.deepEqual(await action('credentials', 'read', { connectorId, credentialRef }), { apiKey: 'fixture-local-tool-key-0000' });

  const sourceInputId = randomUUID();
  const note = 'Current task context only';
  assert.equal((await f.api('/inputs', { method: 'POST', payload: {
    inputId: sourceInputId, viewId: randomUUID(), focus: { scopeId: null, focusSeq: '0' }, target: null, refs: [], text: note,
  } })).status, 202);
  const task = await f.command('task.create', { ...taskArgs('Managed tool task'), sourceInputId });
  assert.equal(task.status, 200);
  const plan = await eventually(claim, value => value?.work?.kind === 'PLAN', 'Plan was claimed');
  const scopeId = (await f.api(`/tasks/${task.data.targetId}/runs`)).data.task.homeScopeId;
  const discoveryGrant = await grant(f, connectorId, scopeId, ['tool.discover', 'tool.run']);
  assert.equal(discoveryGrant.status, 200);
  const context = (skill, extensionId = worker) => action('context', 'read', {
    attemptId: plan.attemptId, leaseToken: plan.leaseToken, extensionId, skill,
  });
  const pinned = { id: 'ind-bridge', version: '2.1.0' };
  const initial = await context(pinned);
  assert.equal(initial.scopeId, scopeId);
  assert.deepEqual(initial.tools, []);
  assert.equal(initial.skills.length, 1);
  assert.match(initial.selectedSkill.markdown, /references\/adapter.md/);
  assert.equal(await readFile(join(initial.selectedSkill.directory, 'references', 'adapter.md'), 'utf8'), 'Local adapter guide');
  assert.ok(initial.memory.items.some(item => item.summary === note));
  assert.equal((await context({ ...pinned, version: '9.0.0' })).selectedSkill, undefined);
  const builtin = await action('context', 'read', { attemptId: plan.attemptId, leaseToken: plan.leaseToken,
    skill: { id: 'extension-creator', version: '1.0.0' } });
  assert.match(builtin.selectedSkill.markdown, /personal-agent-extension validate/);
  assert.deepEqual(await reportConnection('READY', [{ ...tool, inputSchema: { type: 'object', required: 'text' } }]),
    { error: 'BAD_REQUEST' });
  assert.deepEqual(await reportConnection('READY', [{ ...tool, inputSchema: {
    $schema: 'https://personal-agent.local/schema/envelope/v1#/properties/payload', type: 'object', required: 'text',
  } }]), { error: 'BAD_REQUEST' });
  assert.deepEqual(await reportConnection('READY', [{ ...tool, inputSchema: { type: 'object', description: 'x'.repeat(13_000) } }]),
    { error: 'BAD_REQUEST' });
  const large = { ...tool, inputSchema: { ...tool.inputSchema, description: 'x'.repeat(7000) } };
  await reportConnection('READY', [large, { ...large, action: 'tool.other' }]);
  const shortened = await context();
  assert.equal(shortened.toolsTruncated, true);
  assert.deepEqual(shortened.tools.map(item => item.action), [tool.action]);
  assert.equal((await reportConnection('READY')).expiresAt.length, 24);
  assert.equal(await mcpHealth(), 'READY');
  const [discovered] = (await context()).tools;
  assert.deepEqual(discovered, { ...tool, connectorId, capability: 'fixture.tool', major: 1 });
  await f.extensionCommand('fixture.ind-bridge', 'DISABLE', skillPackage.version);
  assert.equal((await context(pinned)).selectedSkill, undefined);
  assert.equal((await revoke(f, discoveryGrant.data)).status, 200);
  assert.deepEqual((await context()).tools, []);
  assert.equal((await grant(f, connectorId, scopeId, ['tool.run'])).status, 200);
  await reportConnection('UNAVAILABLE');
  assert.deepEqual(await action('work', 'report', { ...lease(plan), outcome: 'SUCCEEDED', result: { steps: [{
    key: 'tool', capability: discovered.capability, major: discovered.major, action: discovered.action, connectorId, resourceKey: scopeId,
    params: { text: 'local' }, dependsOn: [], outputKeys: [], required: true, retryLimit: 1,
  }] } }), { status: 'SUCCEEDED' });
  assert.equal(await claim(), null);
  await reportConnection('READY');
  const step = await eventually(claim, value => value?.work?.kind === 'STEP', 'Connected tool step was claimed');
  const preparation = { ...lease(step), connectorId, actionKind: 'tool.run', params: step.work.params };
  const prepared = await action('work', 'prepareOperation', preparation);
  const dispatch = { ...lease(step), operationId: prepared.operationId };
  await reportConnection('UNAVAILABLE');
  const replay = await action('work', 'prepareOperation', { ...preparation, operationSnapshot: true });
  assert.equal(replay.operationId, prepared.operationId);
  assert.equal(replay.dispatchGeneration, '0');
  assert.deepEqual(await action('work', 'authorizeDispatch', dispatch), { error: 'LEASE_STALE' });
  const unrelated = await f.command('task.create', taskArgs('Independent plan during tool outage'));
  assert.equal(unrelated.status, 200);
  const other = await eventually(claim, value => value?.work?.kind === 'PLAN', 'The outage released the only instance slot');
  assert.deepEqual(await action('work', 'report', { ...lease(other), outcome: 'CANCELLED' }), { status: 'CANCELLED' });
  await reportConnection('READY');
  const beforeRefresh = await eventually(claim, value => value?.work?.kind === 'STEP', 'Unsent work retained its retry budget');
  const refreshed = await f.command('connector.put', { kind: 'mcp', settings }, { targetId: connectorId, expectedVersion: assigned.version });
  assert.equal(refreshed.status, 200);
  assert.equal(await mcpHealth(), 'UNAVAILABLE');
  assert.deepEqual(await action('work', 'authorizeDispatch', { ...lease(beforeRefresh), operationId: dispatch.operationId }),
    { error: 'LEASE_STALE' });
  assigned = await assignedConnection();
  await reportConnection('READY');
  const resumed = await eventually(claim, value => value?.work?.kind === 'STEP', 'Refreshed connections release stale claims');
  assert.equal(resumed.existingOperation.operationId, dispatch.operationId);
  const resumedDispatch = { ...lease(resumed), operationId: dispatch.operationId };
  const permitted = await action('work', 'authorizeDispatch', resumedDispatch);
  assert.equal(permitted.permitted, true);
  assert.equal((await action('work', 'authorizeDispatch', resumedDispatch)).permitted, false);
  await reportConnection('UNAVAILABLE');
  assert.equal((await f.command('connector.put', { kind: 'mcp', settings: { ...settings, major: 2 } },
    { targetId: connectorId, expectedVersion: assigned.version })).data.error.code, 'STATE_CONFLICT');
  assert.equal((await f.command('connector.put', { kind: 'mcp', settings: { ...settings, serviceUrl: 'http://127.0.0.1/other' } },
    { targetId: connectorId, expectedVersion: assigned.version })).data.error.code, 'STATE_CONFLICT');
  f.action(worker, '', 'exit', null, true);
  const recovered = await f.ready(worker, 'ACTIVE', row => row.generation !== adapter.generation);
  assert.equal(await mcpHealth(), 'UNAVAILABLE');
  assert.ok((await f.runtime('/extensions')).data.instances.some(item =>
    item.extensionId === worker && item.generation === adapter.generation && item.state === 'LOST'));
  await reportConnection('READY');
  const check = await eventually(claim, value => value?.purpose === 'RECONCILE', 'The new instance can check the original operation');
  assert.equal(check.existingOperation.operationId, dispatch.operationId);
  assert.equal(await action('fixture', 'onStop', {
    commandId: randomUUID(), operationId: dispatch.operationId, connectorId, receiptKey: 'fixture/tool/result',
    dispatchGeneration: permitted.dispatchGeneration, evidenceRef: 'local://tool/result', outcome: 'SUCCEEDED', effect: 'APPLIED',
    reconciliation: { attemptId: check.attemptId, leaseToken: check.leaseToken },
  }), true);
  await f.extensionCommand(worker, 'DISABLE', recovered.version);
  const disabled = await f.ready(worker, 'DISABLED');
  assert.equal(await mcpHealth(), 'UNAVAILABLE');
  const trace = (await f.api(`/runs/${resumed.work.runId}/trace`)).data.items;
  assert.equal(trace.find(item => item.operationId === dispatch.operationId).data.status, 'RESOLVED');
  assert.equal((await f.api(`/tasks/${task.data.targetId}/runs`)).data.task.title, 'Managed tool task');
  await f.extensionCommand(worker, 'ENABLE', disabled.version);
  await f.ready(worker, 'ACTIVE');
  assert.equal(await action('fixture', 'probeShutdown', null), true);
  await f.restart();
  assert.equal(await readFile(join(f.directory, 'shutdown-probe.txt'), 'utf8'), 'LEASE_STALE');
});
