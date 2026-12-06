import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHost, packageDigest } from '../../packages/host/dist/index.js';
import { PrivateConfig } from '../../packages/host/dist/runtime/private-config.js';

export async function eventually(read, condition, description, milliseconds = 10_000) {
  const deadline = Date.now() + milliseconds;
  let value;
  do {
    value = await read();
    if (condition(value)) return value;
    await delay(60);
  } while (Date.now() < deadline);
  assert.fail(`${description}. Last result ${JSON.stringify(value)}`);
}

export const lease = claim => ({ attemptId: claim.attemptId, leaseToken: claim.leaseToken, commandId: randomUUID() });
export const route = (connectorId, threadRef) => ({ connectorId, conversationRef: 'workspace-chat', threadRef, replyToRef: `incoming-${threadRef}` });

export async function fixture(t, { extensions = true, limits = {}, extraWorkspaces = [], channelFixture, configure, extensionPackages = [] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pa-test-'));
  const pending = new Map();
  const queues = new Map();
  const driver = createServer(async (req, res) => {
    if (req.method === 'GET') {
      const next = queues.get(req.url)?.shift();
      if (next) return res.end(JSON.stringify(next));
      res.writeHead(204).end();
      return;
    }
    let data = '';
    for await (const part of req) data += part;
    const platform = req.url.match(/^\/platform\/([^/]+)\/([^/]+)$/);
    if (platform && channelFixture) {
      try { await channelFixture.platform(platform[1], platform[2], JSON.parse(data), res); }
      catch (error) { res.writeHead(500).end(JSON.stringify({ error: error.message })); }
      return;
    }
    const { id, ...result } = JSON.parse(data);
    pending.get(id)?.(result);
    res.end('{}');
  });
  await new Promise(resolve => driver.listen(0, '127.0.0.1', resolve));
  const script = new URL('controlled-extension.mjs', import.meta.url);
  const workspaceId = randomUUID();
  const ownerId = randomUUID();
  const config = {
    workspaceId, ownerId, dataDirectory: join(directory, 'data'),
    adminToken: 'admin-configured-local-test-0001', sessionToken: 'session-configured-local-test-0002',
    csrfToken: 'xsrf-configured-local-test-0003', origin: 'http://personal-agent.test', packages: {}, channels: {},
    limits: { restartDelayMs: 150, restartLimit: 4, leaseMs: 3500, ...limits },
    modelConnectorId: randomUUID(),
    workspaces: Object.fromEntries(extraWorkspaces.map(id => [id, {}])),
  };
  const connectorA = randomUUID();
  const connectorB = randomUUID();
  const receiptToken = 'fixture-source-shared-auth-key';
  const channelsByExtension = new Map();
  for (const [label, connectorId, signingKey] of [['a', connectorA, receiptToken], ['b', connectorB, `${receiptToken}-other`]]) {
    const extensionId = `fixture.channel-${label}`;
    const workspace = channelFixture?.workspaces[label] ?? workspaceId;
    const scope = workspace === workspaceId ? config : config.workspaces[workspace];
    const participants = ['owner', ...(channelFixture?.participants[label] ?? [])];
    scope.channels ??= {};
    scope.channels[connectorId] = { extensionId, receiptToken: signingKey,
      participants: Object.fromEntries(participants.map(participant => [participant, ownerId])) };
    channelsByExtension.set(extensionId, { connectorId, workspace, label, credentialRef: `gateway-fixture-${label}` });
  }
  let host;
  let epoch;
  t.after(async () => {
    await host?.close();
    for (const complete of pending.values()) complete({ error: 'test finished' });
    driver.closeAllConnections();
    await new Promise(resolve => driver.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const driverUrl = `http://127.0.0.1:${driver.address().port}`;
  const agentCapabilities = ['agent.reply', 'agent.resolve', 'agent.plan', 'example.compute'].map(capability => ({
    capability, major: 1, schema: `${capability}@1`,
  }));
  const channels = [{ capability: 'gateway.delivery', major: 1, schema: 'gateway.delivery@1' }];
  const perms = ['gateway.intake', 'gateway.dispatch', 'operation.report', 'work.claim', 'work.report'];
  const declared = [
    ['fixture.agent', agentCapabilities, ['work.claim', 'work.report', 'credential.use']],
    ['fixture.channel-a', channels, perms],
    ['fixture.channel-b', channels, perms],
  ];
  const packages = {};
  if (extensions) for (const [id, capabilities, permissions] of declared) {
    const staged = join(directory, id);
    await mkdir(staged);
    const channel = channelFixture && channelsByExtension.get(id);
    await copyFile(channel ? channelFixture.entry : script, join(staged, 'entry.mjs'));
    if (channel) {
      for (const [name, source] of Object.entries(channelFixture.files)) {
        const destination = join(staged, name);
        await mkdir(dirname(destination), { recursive: true });
        await copyFile(source, destination);
      }
    }
    await writeFile(join(staged, 'fixture-config.json'), JSON.stringify({ url: driverUrl, name: id, capabilities, ...(channel && {
      ...channelFixture.configuration(id), connectorId: channel.connectorId, credentialRef: channel.credentialRef,
    }) }));
    await writeFile(join(staged, 'manifest.json'), JSON.stringify({
      manifestVersion: 1, id, version: '1.0.0', runtime: 'process', protocol: [1], sdkRange: '^1.0.0',
      provides: capabilities, requires: [], permissions: channel ? [...permissions, 'credential.use'] : permissions,
      limits: { maxConcurrent: 4, maxQueueItems: 16, memoryMiB: 192 },
      entrypoints: { backend: 'entry.mjs' },
    }));
    const digest = await packageDigest(staged);
    config.packages[digest] = staged;
    packages[id] = digest;
  }
  for (const { manifest, files } of extensionPackages) {
    const staged = join(directory, manifest.id);
    await mkdir(staged);
    for (const [name, content] of Object.entries({ ...files,
      'manifest.json': JSON.stringify(manifest),
      'fixture-config.json': JSON.stringify({ url: driverUrl, name: manifest.id, capabilities: manifest.provides }),
    })) {
      const destination = join(staged, name);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, content);
    }
    const digest = await packageDigest(staged);
    config.packages[digest] = staged;
    packages[manifest.id] = digest;
  }

  async function request(prefix, path, { method = 'GET', payload, binary, headers = {}, signal, workspace = workspaceId, raw = false } = {}) {
    const base = workspace ? `/${prefix}/v1/workspaces/${workspace}` : `/${prefix}/v1`;
    const url = `http://127.0.0.1:${host.port}${base}${path}`;
    const auth = prefix === 'runtime' ? { Authorization: `Bearer ${config.adminToken}` } : {
      cookie: `pa_session=${config.sessionToken}`, origin: config.origin,
      'x-csrf-token': config.csrfToken, 'x-workspace-epoch': epoch ?? workspaceId,
    };
    const response = await fetch(url, { method, signal, headers: { ...auth, ...headers,
      ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: binary ?? (payload === undefined ? undefined : JSON.stringify(payload)) });
    if (raw) return response;
    if (path.startsWith('/changes') && response.ok) return response;
    if (path.split('?')[0].endsWith('/content') && method === 'GET' && response.ok) {
      return { status: response.status, data: Buffer.from(await response.arrayBuffer()), headers: response.headers };
    }
    const text = await response.text();
    return { status: response.status, data: text ? JSON.parse(text) : null, headers: response.headers };
  }
  const runtime = (path, options) => request('runtime', path, options);
  const api = (path, options) => request('api', path, options);
  const workspaceOf = id => channelsByExtension.get(id)?.workspace ?? workspaceId;
  const installs = async id => (await runtime('/extensions', { workspace: workspaceOf(id) })).data?.items ?? [];
  const ready = (id, state, extra = () => true) => eventually(() => installs(id),
    rows => rows.some(row => row.id === id && row.state === state && extra(row)),
    `Extension ${id} reached ${state}`).then(rows => rows.find(row => row.id === id));
  const extensionCommand = async (id, action, version, digest) => {
    const response = await runtime(`/extensions/${id}/commands`, { workspace: workspaceOf(id), method: 'POST', payload: {
      commandId: randomUUID(), expectedVersion: version, action, packageDigest: digest,
    } });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return response.data;
  };
  const activate = async id => {
    const channel = channelFixture && channelsByExtension.get(id);
    if (channel) {
      const { workspace, connectorId, label, credentialRef } = channel;
      const credential = await runtime(`/config/credentials/${credentialRef}`, {
        workspace, method: 'PUT', payload: { connectorId, extensionId: id, apiKey: channelFixture.credentials[label] },
      });
      assert.equal(credential.status, 200, JSON.stringify(credential.data));
      const snapshot = await api('/workbench', { workspace });
      const registered = await api('/commands', { workspace, method: 'POST',
        headers: { 'x-workspace-epoch': snapshot.data.streamEpoch },
        payload: { commandId: randomUUID(), type: 'connector.put', args: { kind: 'gateway', settings: {}, credentialRef } },
      });
      assert.equal(registered.status, 200, JSON.stringify(registered.data));
      assert.equal(registered.data.targetId, connectorId);
    }
    const install = await extensionCommand(id, 'INSTALL', '0', packages[id]);
    await extensionCommand(id, 'ENABLE', install.version);
    return ready(id, 'ACTIVE');
  };
  async function start({ expectedAuthority = 'READY', reloadConfig = false } = {}) {
    const runtimeConfig = reloadConfig ? await PrivateConfig.load(config.dataDirectory) : config;
    host = await createHost(runtimeConfig);
    const health = await eventually(() => runtime('/health'), value => value.data.authority === expectedAuthority, 'Authority started');
    epoch = health.data.streamEpoch ?? epoch;
    if (expectedAuthority === 'READY') await Promise.all(extraWorkspaces.map(workspace => eventually(
      () => runtime('/health', { workspace }), value => value.data.authority === 'READY', 'Additional workspace started')));
  }
  async function restart(whileStopped, options) {
    await host.close();
    await whileStopped?.();
    await start(options);
  }
  function action(id, port, method, input, detached = false, timeout = 8000) {
    const path = '/' + id;
    if (!queues.has(path)) queues.set(path, []);
    const item = { id: randomUUID(), port, method, input };
    queues.get(path).push(item);
    if (detached) return;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(item.id);
        reject(new Error(`Fixture action ${id}.${port}.${method} timed out`));
      }, timeout);
      pending.set(item.id, result => {
        clearTimeout(timer);
        pending.delete(item.id);
        resolve(result.error ? { error: result.error } : result.result);
      });
    });
  }
  configure?.(config);
  await start();
  return { config, directory, connectorA, connectorB, receiptToken, api, runtime, extensionCommand, activate, ready, action, restart,
    baseUrl: () => `http://127.0.0.1:${host.port}`,
    journalDirectory: join(config.dataDirectory, 'workspaces', workspaceId),
    epoch: () => epoch, command: (type, args, extra) => api('/commands', { method: 'POST', payload: { commandId: randomUUID(), type, args, ...extra } }) };
}
