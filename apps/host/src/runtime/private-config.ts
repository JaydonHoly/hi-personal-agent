import { execFile } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { uuidPattern } from '@personal-agent/protocol';
import { guard } from '../storage/store.js';
import { acquireWriter } from '../storage/writer-lock.js';
import type { CredentialConfig, HostConfig } from './model.js';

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

export class PrivateConfig {
  private updates: Promise<unknown> = Promise.resolve();
  private credentials: Record<string, CredentialConfig>;
  private readonly issuedKeys = new Set<string>();

  constructor(private readonly config: HostConfig) {
    this.credentials = { ...config.credentials };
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

  put(workspaceId: string, ref: string, input: Omit<CredentialConfig, 'workspaceId'>) {
    const next = this.updates.then(async () => {
      const credential = { ...input, workspaceId };
      this.validate(ref, credential);
      const { dataDirectory: directory, ...system } = this.config;
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await protect(directory, true);
      const target = join(directory, 'config.json');
      const temporary = target + '.' + randomUUID();
      const release = acquireWriter(directory);
      try {
        let latest = this.credentials;
        const previousFile = await lstat(target).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (previousFile) {
          guard(previousFile.isFile(), 'FORBIDDEN', 'Private configuration must be a regular file');
          try {
            const persisted = JSON.parse(await readFile(target, 'utf8')) as HostConfig;
            guard(persisted.workspaceId === this.config.workspaceId && persisted.ownerId === this.config.ownerId,
              'FORBIDDEN', 'Private configuration belongs to a different owner');
            latest = persisted.credentials ?? {};
          } catch {
            guard(false, 'UNAVAILABLE', 'Cannot update the current private configuration');
          }
        }
        const previous = Object.hasOwn(latest, ref) ? latest[ref] : undefined;
        guard(!previous || (previous.workspaceId === workspaceId && previous.connectorId === input.connectorId &&
          previous.extensionId === input.extensionId), 'STATE_CONFLICT', 'Credential binding is already fixed');
        const credentials = { ...latest, [ref]: credential };
        this.validateSeparation(credentials);
        const empty = await open(temporary, 'wx', 0o600);
        await empty.close();
        await protect(temporary, false);
        const file = await open(temporary, 'w', 0o600);
        try {
          await file.writeFile(JSON.stringify({ ...system, credentials }, null, 2) + '\n', 'utf8');
          await file.sync();
        } finally { await file.close(); }
        await rename(temporary, target);
        if (process.platform !== 'win32') {
          const handle = await open(directory, 'r');
          try { await handle.sync(); } finally { await handle.close(); }
        }
        this.credentials = credentials;
        for (const updated of Object.values(credentials)) this.issuedKeys.add(updated.apiKey);
      } finally {
        try { await unlink(temporary).catch(() => {}); } finally { release(); }
      }
      return { credentialRef: ref, state: 'CONFIGURED' };
    });
    this.updates = next.catch(() => {});
    return next;
  }
}
