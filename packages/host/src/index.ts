import { mkdir, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { uuidPattern } from '@personal-agent/protocol';
import { agentProvider, type HostConfig } from './runtime/model.js';
import { Supervisor } from './runtime/supervisor.js';
import { AuthorityClient } from './storage/client.js';
import { createTransport } from './transport/http.js';
import { prepareRestoredWorkspace } from './storage/recovery.js';
import { PrivateConfig } from './runtime/private-config.js';
import { WorkspaceInputLinks } from './runtime/input-links.js';
import { agentProviders, startAgent } from './runtime/agent.js';

export type { HostConfig } from './runtime/model.js';
export { packageDigest } from './runtime/packages.js';
export { prepareRestoredWorkspace } from './storage/recovery.js';

export async function createHost(config: HostConfig, options: { port?: number; address?: string } = {}) {
  const uuid = new RegExp(uuidPattern);
  const origin = new URL(config.origin);
  const tokens = [config.adminToken, config.sessionToken, config.csrfToken];
  const spaceIds = [config.workspaceId, ...Object.keys(config.workspaces ?? {})];
  const declarations = [config, ...Object.values(config.workspaces ?? {})];
  const registrations = declarations.flatMap(space => Object.entries(space.channels ?? {}));
  const channelSecrets = registrations.flatMap(([, channel]) => channel.receiptToken ? [channel.receiptToken] : []);
  if (!uuid.test(config.workspaceId) || !uuid.test(config.ownerId) || origin.origin !== config.origin ||
    !['http:', 'https:'].includes(origin.protocol) || tokens.some(token => typeof token !== 'string' || !/^[A-Za-z0-9_-]{24,200}$/.test(token)) ||
    new Set(tokens).size !== tokens.length || !config.dataDirectory || new Set(spaceIds).size !== spaceIds.length ||
    spaceIds.some(id => !uuid.test(id)) || registrations.some(([id]) => !uuid.test(id))) throw new Error('Invalid host identity, origin, storage or credentials');
  if (new Set(registrations.map(([id]) => id)).size !== registrations.length) throw new Error('A source connector must belong to one workspace');
  const bashConnectors = declarations.flatMap(space => space.agent?.bash ? [space.agent.bash.connectorId] : []);
  if (new Set(bashConnectors.concat(registrations.map(([id]) => id))).size !== bashConnectors.length + registrations.length) {
    throw new Error('A Bash connector requires a dedicated workspace binding');
  }
  if (channelSecrets.length !== new Set(channelSecrets).size) throw new Error('Each signed channel requires a distinct signing key');
  const dataDirectory = resolve(config.dataDirectory);
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  const privateRoot = await realpath(dataDirectory);
  const staticDirectory = config.staticDirectory && await realpath(config.staticDirectory);
  if (staticDirectory && (privateRoot === staticDirectory || privateRoot.startsWith(staticDirectory + sep) ||
    staticDirectory.startsWith(privateRoot + sep))) throw new Error('Workbench assets must be separate from private runtime files');
  const privateConfig = new PrivateConfig({ ...config, dataDirectory: privateRoot });
  const spaces = new Map<string, { authority: AuthorityClient; supervisor: Supervisor;
    transport: ReturnType<typeof createTransport>; stopAgent?: () => Promise<void> }>();
  let inputLinks: WorkspaceInputLinks | undefined;
  try {
    for (const workspaceId of spaceIds) {
      const declared = workspaceId === config.workspaceId ? config : config.workspaces![workspaceId];
      if (declared.modelConnectorId && !uuid.test(declared.modelConnectorId)) throw new Error('Invalid workspace model connector');
      const providers = agentProviders(declared, uuid);
      if (declared.agent) privateConfig.checkPublic(declared.agent);
      const modelBinding = declared.modelCredentialRef ? privateConfig.binding(workspaceId, declared.modelCredentialRef) : undefined;
      if (declared.modelCredentialRef && (!declared.agent || !modelBinding ||
        modelBinding.connectorId !== declared.modelConnectorId || modelBinding.extensionId !== agentProvider)) {
        throw new Error('Invalid workspace model credential binding');
      }
      const entries = Object.entries(declared.channels ?? {});
      const owners = entries.map(([, channel]) => channel.extensionId);
      if (owners.length !== new Set(owners).size || owners.some(id => !/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/.test(id))) {
        throw new Error('Each channel connection requires a separately registered extension ID');
      }
      const directory = join(privateRoot, 'workspaces', workspaceId);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const physicalDirectory = await realpath(directory);
      if (physicalDirectory !== directory) throw new Error('Workspace directory must stay under the private data root');
      const channels = Object.fromEntries(entries.map(([id, channel]) =>
        [id, { extensionId: channel.extensionId, participants: channel.participants }]));
      const authority = new AuthorityClient({ directory, workspaceId, ownerId: config.ownerId,
        channels, providers: modelBinding ? declared.providers : providers, limits: config.limits,
        modelConnectorId: declared.modelConnectorId, agent: declared.agent,
        ...(modelBinding && { modelBinding: { ...modelBinding, ref: declared.modelCredentialRef! } }) });
      const scoped = { ...config, workspaceId, channels: declared.channels, providers, agent: declared.agent,
        modelConnectorId: declared.modelConnectorId, modelCredentialRef: declared.modelCredentialRef,
        artifactDirectory: join(directory, 'artifacts'), staticDirectory };
      const supervisor = new Supervisor(authority, scoped, privateConfig);
      const transport = createTransport(authority, supervisor, scoped, privateConfig, id => spaces.has(id));
      const stopAgent = startAgent(authority, privateConfig, scoped);
      spaces.set(workspaceId, { authority, supervisor, transport, stopAgent });
    }
  } catch (error) {
    await closeSpaces();
    throw error;
  }
  if (spaces.size > 1) inputLinks = new WorkspaceInputLinks(spaces);
  const fallback = spaces.get(config.workspaceId)!;
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10_000, keepAliveTimeout: 5000, maxHeaderSize: 8192 }, (req, res) => {
    const path = req.url ?? '/';
    const target = path.match(/^\/(api|runtime)\/v1\/workspaces\/([^/?]+)/);
    if (target) {
      const space = spaces.get(target[2]);
      if (space) return space.transport.handler(req, res);
    }
    if (/^\/api\/v1\/(inputs|commands)([/?]|$)/.test(path)) {
      req.url = path.replace('/api/v1', `/api/v1/workspaces/${config.workspaceId}`);
    }
    fallback.transport.handler(req, res);
  });
  server.maxHeadersCount = 48;
  const address = options.address ?? '127.0.0.1';
  const port = options.port ?? 0;
  async function closeSpaces() {
    await inputLinks?.close();
    await Promise.all([...spaces.values()].map(async ({ transport, supervisor, authority, stopAgent }) => {
      transport.close();
      await stopAgent?.();
      await supervisor.close();
      await authority.close();
    }));
  }
  const close = async () => {
    for (const { transport } of spaces.values()) transport.close();
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    await closeSpaces();
  };
  try {
    await new Promise<void>((ready, reject) => {
      server.once('error', reject);
      server.listen(port, address, () => {
        server.removeListener('error', reject);
        ready();
      });
    });
  } catch (error) {
    await close();
    throw error;
  }
  const bound = server.address();
  if (!bound || typeof bound === 'string') { await close(); throw new Error('Host failed to bind'); }
  return { port: bound.port, address: bound.address, close };
}

async function main() {
  const [command, argument, portArg] = process.argv.slice(2);
  if (command === 'package-digest' && argument) {
    const { packageDigest } = await import('./runtime/packages.js');
    process.stdout.write((await packageDigest(resolve(argument))) + '\n');
    return;
  }
  if ((command !== 'serve' && command !== 'prepare-restored-db') || !argument) {
    throw new Error('Usage: pnpm start serve <config.json> [port], pnpm start prepare-restored-db <config.json>, or pnpm start package-digest <directory>');
  }
  const runtimePath = resolve(argument);
  const dataDirectory = basename(runtimePath).toLowerCase() === 'config.json' ? dirname(runtimePath) : runtimePath;
  const config = await PrivateConfig.load(dataDirectory);
  if (command === 'prepare-restored-db') {
    const workspaceId = portArg ?? config.workspaceId;
    if (workspaceId !== config.workspaceId && !Object.hasOwn(config.workspaces ?? {}, workspaceId)) throw new Error('Workspace is not configured');
    const directory = join(dataDirectory, 'workspaces', workspaceId);
    if (!(await stat(join(directory, 'events.jsonl'))).isFile()) throw new Error('Restored workspace log must be an existing file');
    const epoch = prepareRestoredWorkspace(directory, workspaceId, config.ownerId);
    process.stdout.write(`Restored workspace epoch ${epoch}. Dispatch is paused.\n`);
    return;
  }
  const port = Number(portArg ?? (new URL(config.origin).port || 8787));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid listening port');
  const host = await createHost(config, { port });
  process.stdout.write(`Personal Agent listening at http://${host.address}:${host.port}\n`);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void host.close().catch(() => { process.exitCode = 1; });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  void main().catch(error => {
    console.error(error instanceof Error ? error.message : 'Host failed');
    process.exitCode = 1;
  });
}
