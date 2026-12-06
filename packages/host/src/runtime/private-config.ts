import { execFile } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { ProtocolError, uuidPattern } from '@personal-agent/protocol';
import { normalizeBaseURL } from '@personal-agent/builtin/agent-adapter';
import { guard } from '../storage/store.js';
import { acquireWriter } from '../storage/writer-lock.js';
import { agentProvider, type CredentialConfig, type HostConfig, type WorkspaceConfig } from './model.js';

const exec = promisify(execFile);
const refPattern = /^[a-zA-Z0-9_.-]{1,100}$/;
const extensionPattern = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/;
const uuid = new RegExp(uuidPattern);
const acl = `
$ErrorActionPreference = 'Stop'
$path = $env:PERSONAL_AGENT_PRIVATE_PATH
$item = Get-Item -LiteralPath $path -Force
if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Config paths must be regular files or directories' }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = if ($item.PSIsContainer) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) { throw 'Config path belongs to another account' }
$acl.SetAccessRuleProtection($true, $false)
foreach ($rule in $acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier])) { $acl.RemoveAccessRuleSpecific($rule) }
if ($item.PSIsContainer) {
  $grant = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
} else {
  $grant = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow')
}
$acl.AddAccessRule($grant)
if ($item.PSIsContainer) { [IO.Directory]::SetAccessControl($path, $acl) } else { [IO.File]::SetAccessControl($path, $acl) }
`;

async function protect(path: string, directory: boolean): Promise<void> {
  const info = await lstat(path);
  guard(directory ? info.isDirectory() : info.isFile(), 'FORBIDDEN', 'Private configuration path must be local and regular');
  if (process.platform !== 'win32') {
    guard(typeof process.getuid !== 'function' || info.uid === process.getuid(), 'FORBIDDEN', 'Private configuration must belong to the host account');
    await chmod(path, directory ? 0o700 : 0o600);
    return;
  }
  await exec(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', acl],
    { windowsHide: true, env: { ...process.env, PERSONAL_AGENT_PRIVATE_PATH: path } });
}

export type CredentialBinding = Omit<CredentialConfig, 'apiKey'>;
type StoredConfig = Omit<HostConfig, 'dataDirectory'>;
type ModelWrite = { baseURL: string; name: string; apiKey?: string; expectedRevision: string };

const declaration = (config: StoredConfig, workspaceId: string): WorkspaceConfig =>
  config.workspaceId === workspaceId ? config : config.workspaces![workspaceId];

export class PrivateConfig {
  private updates: Promise<unknown> = Promise.resolve();
  private stored: StoredConfig;
  private readonly credentials: Record<string, CredentialConfig>;
  private readonly issuedKeys = new Set<string>();

  constructor(private readonly config: HostConfig) {
    const { dataDirectory: _directory, ...stored } = config;
    this.stored = stored;
    this.credentials = { ...stored.credentials };
    this.validateSeparation(this.credentials);
    for (const [ref, credential] of Object.entries(this.credentials)) {
      this.validate(ref, credential);
      this.issuedKeys.add(credential.apiKey);
    }
  }

  static async load(directory: string): Promise<HostConfig> {
    const path = join(resolve(directory), 'config.json');
    await protect(directory, true);
    await protect(path, false);
    let config: unknown;
    try { config = JSON.parse(await readFile(path, 'utf8')); }
    catch { throw new Error('Invalid private config.json'); }
    guard(config && typeof config === 'object' && !Array.isArray(config), 'BAD_REQUEST', 'Private configuration must be a JSON object');
    return { ...config, dataDirectory: directory } as HostConfig;
  }

  private validate(ref: string, credential: CredentialConfig): void {
    guard(refPattern.test(ref) && credential && typeof credential.apiKey === 'string' &&
      credential.apiKey.length >= 12 && credential.apiKey.length <= 4096 && uuid.test(credential.workspaceId) &&
      uuid.test(credential.connectorId) && extensionPattern.test(credential.extensionId),
    'BAD_REQUEST', 'Invalid credential reference, scope or API key');
    guard(credential.workspaceId === this.config.workspaceId || Object.hasOwn(this.config.workspaces ?? {}, credential.workspaceId),
      'NOT_FOUND', 'Credential workspace is not configured');
  }

  private validateSeparation(credentials: Record<string, CredentialConfig>): void {
    const publicIds = Object.entries(credentials).flatMap(([ref, credential]) =>
      [ref, credential.workspaceId, credential.connectorId, credential.extensionId]);
    guard(Object.values(credentials).every(({ apiKey }) => typeof apiKey === 'string' && apiKey &&
      !publicIds.some(id => typeof id === 'string' && id.includes(apiKey))), 'BAD_REQUEST', 'API keys cannot appear in credential identifiers');
  }

  binding(workspaceId: string, ref: string): CredentialBinding | undefined {
    const credential = Object.hasOwn(this.credentials, ref) ? this.credentials[ref] : undefined;
    if (!credential || credential.workspaceId !== workspaceId) return;
    const { apiKey: _key, ...binding } = credential;
    return binding;
  }

  read(workspaceId: string, connectorId: string, ref: string): string {
    const binding = this.binding(workspaceId, ref);
    guard(binding?.connectorId === connectorId, 'FORBIDDEN', 'Credential is outside this connector scope');
    return this.credentials[ref].apiKey;
  }

  status(workspaceId: string) {
    return Object.keys(this.credentials).flatMap(ref => {
      const binding = this.binding(workspaceId, ref);
      return binding ? [{ credentialRef: ref, connectorId: binding.connectorId, extensionId: binding.extensionId, state: 'CONFIGURED' }] : [];
    });
  }

  private model(config: StoredConfig, workspaceId: string, legacyRef?: string) {
    const current = declaration(config, workspaceId);
    const ref = current.modelCredentialRef ?? legacyRef;
    const credential = ref ? config.credentials?.[ref] : undefined;
    return {
      current, ref, model: current.agent?.model,
      key: credential?.workspaceId === workspaceId && credential.connectorId === current.modelConnectorId &&
        credential.extensionId === agentProvider ? credential.apiKey : undefined,
    };
  }

  private modelRevision(saved: ReturnType<PrivateConfig['model']>) {
    return createHmac('sha256', this.config.adminToken).update(JSON.stringify([
      saved.model, saved.current.modelConnectorId, saved.ref, saved.key,
      saved.current.providers?.['agent.reply@1'],
    ])).digest('hex');
  }

  modelStatus(workspaceId: string, legacyRef?: string, externalAgent = false) {
    const saved = this.model(this.stored, workspaceId, legacyRef);
    const active = declaration(this.config, workspaceId);
    const provider = saved.current.providers?.['agent.reply@1'];
    return { baseURL: saved.model?.baseURL ?? '', name: saved.model?.name ?? '', hasApiKey: Boolean(saved.key),
      managedExternally: externalAgent || Boolean(provider && provider !== agentProvider),
      revision: this.modelRevision(saved),
      restartRequired: JSON.stringify([saved.model, saved.current.modelConnectorId, saved.ref]) !==
        JSON.stringify([active.agent?.model, active.modelConnectorId, active.modelCredentialRef ?? legacyRef]) };
  }

  async putModel(workspaceId: string, legacyRef: string | undefined, input: ModelWrite, externalAgent: boolean) {
    const name = input.name.trim();
    let baseURL: string;
    try { baseURL = normalizeBaseURL(input.baseURL); }
    catch { throw new ProtocolError('BAD_REQUEST', 'Model base URL must be HTTP(S) without credentials, a query or fragment'); }
    const key = input.apiKey?.trim();
    guard(baseURL.length <= 2048, 'BAD_REQUEST', 'The normalized model URL exceeds 2048 characters');
    guard(name, 'BAD_REQUEST', 'Model name is required');
    if (input.apiKey !== undefined) guard(key && /^[!-~]{12,4096}$/.test(key), 'BAD_REQUEST', 'Model API key is invalid');
    guard(!key || ![this.config.adminToken, this.config.sessionToken, this.config.csrfToken].includes(key),
      'BAD_REQUEST', 'The model API key must differ from Host credentials');
    this.checkPublic({ baseURL, name });
    guard(!key || (!name.includes(key) && !baseURL.includes(key)), 'BAD_REQUEST', 'Enter the API key in the credential field only');
    await this.update(latest => {
      const saved = this.model(latest, workspaceId, legacyRef);
      const revision = this.modelRevision(saved);
      guard(input.expectedRevision === revision, 'STATE_CONFLICT', 'Model settings changed. Reload before saving.', revision);
      const provider = saved.current.providers?.['agent.reply@1'];
      guard(!externalAgent && (!provider || provider === agentProvider), 'STATE_CONFLICT', 'An external extension manages this workspace model');
      const previousURL = saved.model && normalizeBaseURL(saved.model.baseURL);
      const sameOrigin = previousURL && new URL(previousURL).origin === new URL(baseURL).origin;
      const apiKey = key ?? (sameOrigin ? saved.key : undefined);
      guard(apiKey && /^[!-~]{12,4096}$/.test(apiKey), 'BAD_REQUEST', 'Enter an API key for this model endpoint');
      if (saved.current.modelConnectorId && saved.ref && previousURL === baseURL && saved.model?.name === name && apiKey === saved.key) return latest;
      const active = declaration(this.config, workspaceId);
      const activeRef = active.modelCredentialRef ?? legacyRef;
      const connectorId = randomUUID();
      const ref = 'agent-model.' + workspaceId + '.' + connectorId;
      const credentials = { ...latest.credentials };
      const credential = { apiKey, workspaceId, connectorId, extensionId: agentProvider };
      this.validate(ref, credential);
      if (saved.current.modelCredentialRef && saved.current.modelCredentialRef !== activeRef) delete credentials[saved.current.modelCredentialRef];
      credentials[ref] = credential;
      const settings = { modelConnectorId: connectorId, modelCredentialRef: ref,
        agent: { ...saved.current.agent, model: { baseURL, name } } };
      return workspaceId === latest.workspaceId ? { ...latest, ...settings, credentials } :
        { ...latest, workspaces: { ...latest.workspaces, [workspaceId]: { ...saved.current, ...settings } }, credentials };
    });
    return this.modelStatus(workspaceId, legacyRef, externalAgent);
  }

  pairCode(workspaceId: string, commandId: string): string {
    return createHmac('sha256', this.config.adminToken).update(`device-pair\0${workspaceId}\0${commandId}`).digest('base64url');
  }

  checkPublic(value: unknown): void {
    const secrets = [this.config.adminToken, this.config.sessionToken, this.config.csrfToken,
      ...this.issuedKeys,
      ...[this.config.channels, ...Object.values(this.config.workspaces ?? {}).map(space => space.channels)]
        .flatMap(channels => Object.values(channels ?? {}).flatMap(channel => channel.receiptToken ? [channel.receiptToken] : []))];
    const nodes = [value];
    while (nodes.length) {
      const node = nodes.pop();
      if (typeof node === 'string') {
        guard(!secrets.some(secret => secret && node.includes(secret)), 'FORBIDDEN', 'Private configuration values require a credential reference');
      } else if (node && typeof node === 'object') {
        if (Array.isArray(node)) nodes.push(...node);
        else for (const [key, item] of Object.entries(node)) nodes.push(key, item);
      }
    }
  }

  async put(workspaceId: string, ref: string, input: Omit<CredentialConfig, 'workspaceId'>) {
    const credential = { ...input, workspaceId };
    this.validate(ref, credential);
    await this.update(latest => {
      const credentials = { ...latest.credentials };
      this.checkBinding(credentials, ref, credential);
      credentials[ref] = credential;
      return { ...latest, credentials };
    });
    this.credentials[ref] = credential;
    return { credentialRef: ref, state: 'CONFIGURED' };
  }

  private checkBinding(credentials: Record<string, CredentialConfig>, ref: string, input: CredentialConfig) {
    const previous = Object.hasOwn(credentials, ref) ? credentials[ref] : undefined;
    guard(!previous || (previous.workspaceId === input.workspaceId && previous.connectorId === input.connectorId &&
      previous.extensionId === input.extensionId), 'STATE_CONFLICT', 'Credential binding is already fixed');
  }

  private update(apply: (config: StoredConfig) => StoredConfig) {
    const next = this.updates.then(async () => {
      const directory = this.config.dataDirectory;
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await protect(directory, true);
      const target = join(directory, 'config.json');
      const temporary = target + '.' + randomUUID();
      const release = acquireWriter(directory);
      try {
        let latest = this.stored;
        const previousFile = await lstat(target).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (previousFile) {
          guard(previousFile.isFile(), 'FORBIDDEN', 'Private configuration must be a regular file');
          try {
            const { dataDirectory: _directory, ...persisted } = JSON.parse(await readFile(target, 'utf8')) as HostConfig;
            guard(persisted.workspaceId === this.config.workspaceId && persisted.ownerId === this.config.ownerId,
              'FORBIDDEN', 'Private configuration belongs to a different owner');
            latest = persisted;
          } catch {
            guard(false, 'UNAVAILABLE', 'Cannot update the current private configuration');
          }
        }
        this.stored = latest;
        for (const credential of Object.values(latest.credentials ?? {})) this.issuedKeys.add(credential.apiKey);
        const updated = apply(latest);
        const credentials = updated.credentials ?? {};
        this.validateSeparation(credentials);
        const empty = await open(temporary, 'wx', 0o600);
        await empty.close();
        await protect(temporary, false);
        const file = await open(temporary, 'w', 0o600);
        try {
          await file.writeFile(JSON.stringify(updated, null, 2) + '\n', 'utf8');
          await file.sync();
        } finally { await file.close(); }
        await rename(temporary, target);
        if (process.platform !== 'win32') {
          const handle = await open(directory, 'r');
          try { await handle.sync(); } finally { await handle.close(); }
        }
        this.stored = updated;
        for (const credential of Object.values(credentials)) this.issuedKeys.add(credential.apiKey);
      } finally {
        try { await unlink(temporary).catch(() => {}); } finally { release(); }
      }
    });
    this.updates = next.catch(() => {});
    return next;
  }
}
