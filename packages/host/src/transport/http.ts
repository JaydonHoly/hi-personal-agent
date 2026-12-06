import { createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { counterPattern, maxFrameBytes, ProtocolError, uuidPattern, validateUiTarget } from '@personal-agent/protocol';
import type { HostMethod, UiMount, WorkClaim } from '@personal-agent/protocol';
import type { ExtensionPackage, HostConfig, WorkerIdentity } from '../runtime/model.js';
import { loadPackage, readPackageText } from '../runtime/packages.js';
import type { PrivateConfig } from '../runtime/private-config.js';
import type { Supervisor } from '../runtime/supervisor.js';
import { maxListKey, type Collection, type ListKey } from '../storage/authority.js';
import type { AuthorityClient } from '../storage/client.js';
import { guard, hash } from '../storage/store.js';
import { ChangeStream } from './changes.js';
import { Blobs } from './blobs.js';
import {
  hostRequests, validateCommand, validateCredentialWrite, validateDispatchControl, validateExtensionCommand, validateIngress, validateInput, validateModelWrite, validatePair,
  validatePublish, validateUpload, validateView,
} from './contracts.js';

const uuid = new RegExp(uuidPattern);
const counter = new RegExp(counterPattern);
const issueId = (value: string | null | undefined) => {
  guard(value && uuid.test(value), 'BAD_REQUEST', 'Expected UUID');
  return value;
};
const header = (req: IncomingMessage, key: string) => {
  const value = req.headers[key];
  return typeof value === 'string' ? value : undefined;
};
const bearer = (req: IncomingMessage) => header(req, 'authorization')?.match(/^Bearer (\S+)$/)?.[1];

function equal(value: string | undefined, secret: string | undefined): boolean {
  if (!value || !secret) return false;
  const a = Buffer.from(value);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req: IncomingMessage) {
  guard(header(req, 'content-type')?.split(';')[0].trim() === 'application/json', 'BAD_REQUEST', 'Expected application/json');
  guard(Number(header(req, 'content-length') ?? 0) <= maxFrameBytes, 'RATE_LIMITED', 'Request body is too large');
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const part of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += part.length;
    guard(bytes <= maxFrameBytes, 'RATE_LIMITED', 'Request body is too large');
    chunks.push(part);
  }
  const raw = Buffer.concat(chunks, bytes);
  let json: unknown;
  try { json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
  catch { throw new ProtocolError('BAD_REQUEST', 'Malformed JSON body'); }
  return { raw, json };
}
const body = async (req: IncomingMessage) => (await readBody(req)).json;

function mergeBody(payload: unknown, path: Record<string, string>) {
  guard(payload && typeof payload === 'object' && !Array.isArray(payload), 'BAD_REQUEST', 'Expected a JSON object');
  for (const field of Object.keys(path)) {
    guard(!Object.hasOwn(payload, field) || (payload as Record<string, unknown>)[field] === path[field],
      'BAD_REQUEST', 'Body identity conflicts with URL');
  }
  return { ...payload, ...path };
}

function respond(res: ServerResponse, code: number, data?: unknown): void {
  if (res.destroyed) return;
  if (code === 204) { res.writeHead(204).end(); return; }
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function fail(res: ServerResponse, error: unknown): void {
  if (res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  const fault = error instanceof ProtocolError ? error : new ProtocolError('UNAVAILABLE', 'Host could not complete the request');
  const status = { BAD_REQUEST: 400, UNAUTHENTICATED: 401, FORBIDDEN: 403, NOT_FOUND: 404, CURSOR_GONE: 410,
    STATE_CONFLICT: 409, IDEMPOTENCY_CONFLICT: 409, LEASE_STALE: 409, OPERATION_CONFLICT: 409, RECOVERY_REQUIRED: 409,
    UNSUPPORTED_CAPABILITY: 422, INVALID_TRANSITION: 422, RATE_LIMITED: 429, UNAVAILABLE: 503, COMMIT_UNKNOWN: 503,
  }[fault.code] ?? 503;
  const { code, message, retryAfterMs, currentVersion } = fault;
  if (retryAfterMs) res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
  respond(res, status, { error: { code, message, retryAfterMs, currentVersion } });
}

function size(url: URL): number {
  const limit = url.searchParams.get('limit') ?? '30';
  guard(counter.test(limit) && Number(limit) >= 1 && Number(limit) <= 100, 'BAD_REQUEST', 'Invalid page limit');
  return Number(limit);
}

function workerClaim(value: WorkClaim) {
  const { work, ...lease } = value;
  if (work.kind === 'DELIVERY') return { ...lease, work: { kind: 'NOTIFICATION', notificationId: work.notificationId }, spec: work };
  const address = work.kind === 'STEP' ? { kind: 'STEP', stepId: lease.workId, runId: work.runId, revisionNo: work.revisionNo } :
    work.kind === 'TURN_TOOL' ? { kind: 'TURN_TOOL', turnId: work.turnId } :
    work.kind === 'PLAN' ? { kind: 'PLAN', runId: work.runId, revisionNo: work.revisionNo } :
      work.kind === 'REPLY' ? { kind: 'REPLY', turnId: work.turnId } : { kind: 'RESOLVE_INPUT', inputId: work.inputId };
  return { ...lease, work: address, spec: work };
}

export function createTransport(authority: AuthorityClient, supervisor: Supervisor, config: HostConfig, privateConfig: PrivateConfig,
  hasWorkspace: (workspaceId: string) => boolean) {
  const stream = new ChangeStream(authority);
  const blobs = config.artifactDirectory ? new Blobs(config.artifactDirectory) : undefined;
  const workbenchDevice = config.ownerId;
  const lowPriorityLimit = 48;
  let pending = 0;
  let controlPending = 0;
  const scope = `/api/v1/workspaces/${config.workspaceId}`;
  const runtime = `/runtime/v1/workspaces/${config.workspaceId}`;
  const publicBody = async (req: IncomingMessage) => {
    const value = await body(req);
    privateConfig.checkPublic(value);
    return value;
  };

  const sign = (value: string) => createHmac('sha256', config.sessionToken).update(value).digest('base64url');
  const cursor = (namespace: string, position: ListKey | string | number | null) => {
    if (position === null) return null;
    const value = Buffer.from(JSON.stringify([config.workspaceId, namespace, position])).toString('base64url');
    return `${value}.${sign(value)}`;
  };
  const position = <T>(namespace: string, value: string | null, initial: T): T => {
    if (value === null) return initial;
    guard(value.length <= 1024, 'BAD_REQUEST', 'Cursor is invalid');
    const [payload, signature, extra] = value.split('.');
    guard(!extra && equal(signature, sign(payload)), 'BAD_REQUEST', 'Cursor is invalid');
    const [workspace, bound, offset] = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as [string, string, T];
    guard(workspace === config.workspaceId && bound === namespace, 'BAD_REQUEST', 'Cursor belongs to a different query');
    return offset;
  };
  const list = <T extends { nextKey: ListKey | null }>(namespace: string, result: T) => {
    const { nextKey, ...rest } = result;
    return { ...rest, nextCursor: cursor(namespace, nextKey) };
  };

  const handler: RequestListener = (req, res) => {
    void handle(req, res).catch(error => {
      req.resume();
      fail(res, error);
    });
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', config.origin);
    const path = url.pathname;
    const control = path === runtime || path.startsWith(runtime + '/');
    const api = path === scope || path.startsWith(scope + '/');
    const method = req.method;
    if (!control && !api) {
      guard(!path.startsWith('/api/') && !path.startsWith('/runtime/') && method === 'GET', 'NOT_FOUND', 'Endpoint is unavailable');
      return serveStatic(path, res, config.staticDirectory);
    }
    if (control) {
      guard(equal(bearer(req), config.adminToken), 'UNAUTHENTICATED', 'Management credential required');
      guard(controlPending < 16, 'RATE_LIMITED', 'Control request capacity reached');
      controlPending++;
      try { await manage(req, res, url, path.slice(runtime.length)); } finally { controlPending--; }
      return;
    }
    const endpoint = path.slice(scope.length);
    const reserve = method === 'POST' && ['/inputs', '/commands'].includes(endpoint) ||
      method === 'PUT' && endpoint.startsWith('/views/');
    guard(pending < (reserve ? 64 : lowPriorityLimit), 'RATE_LIMITED', 'API request capacity reached');
    pending++;
    try { await business(req, res, url, endpoint); } finally { pending--; }
  }

  async function manage(req: IncomingMessage, res: ServerResponse, url: URL, path: string): Promise<void> {
    if (req.method === 'GET' && path === '/health') {
      let health: Awaited<ReturnType<import('../storage/authority.js').Authority['health']>> | undefined;
      try { health = await authority.call('health', [], true); } catch { /* The control server remains reachable. */ }
      if (health) res.setHeader('X-Workspace-Epoch', health.streamEpoch);
      return respond(res, 200, { ...health, authority: health ? 'READY' : authority.state === 'STARTING' ? 'STARTING' : 'UNAVAILABLE',
        control: 'READY', reason: health ? undefined : authority.reason, runningInstances: supervisor.size() });
    }
    if (req.method === 'GET' && path === '/config/credentials') return respond(res, 200, { items: privateConfig.status(config.workspaceId) });
    if (path === '/config/model' && (req.method === 'GET' || req.method === 'PUT')) {
      const [connector, externalAgent] = await Promise.all([
        config.modelConnectorId ? authority.call('modelConnector', [], true) : undefined,
        authority.call('externalAgentConfigured', [], true),
      ]);
      const legacyRef = connector?.credentialRef ?? undefined;
      if (req.method === 'GET') return respond(res, 200, privateConfig.modelStatus(config.workspaceId, legacyRef, externalAgent));
      const origin = header(req, 'origin');
      guard(!origin || equal(origin, config.origin), 'FORBIDDEN', 'Model settings require the Host origin');
      guard(!connector || connector.kind === 'model', 'STATE_CONFLICT', 'The current connection belongs to another capability');
      const input = validateModelWrite(await body(req));
      return respond(res, 200, await privateConfig.putModel(config.workspaceId, legacyRef, input, externalAgent));
    }
    const credential = path.match(/^\/config\/credentials\/([a-zA-Z0-9_.-]{1,100})$/);
    if (req.method === 'PUT' && credential) {
      await authority.call('header', [], true);
      const request = validateCredentialWrite(await body(req));
      return respond(res, 200, await privateConfig.put(config.workspaceId, credential[1], request));
    }
    const { epoch } = await authority.call('header', [], true);
    res.setHeader('X-Workspace-Epoch', epoch);
    if (req.method === 'GET' && path === '/extensions') {
      const query = url.searchParams.get('q')?.trim();
      guard(query === undefined || query.length <= 200, 'BAD_REQUEST', 'Extension search is too long');
      return respond(res, 200, await authority.call('extensions', [query], true));
    }
    const readme = path.match(/^\/extensions\/([a-z][a-z0-9-]*\.[a-z][a-z0-9-]*)\/readme$/);
    if (req.method === 'GET' && readme) {
      const { digest, packageVersion } = await authority.call('extensionInfo', [readme[1]], true);
      const pkg = await loadPackage(digest, config.packages ?? {});
      let markdown: string;
      try {
        markdown = await readPackageText(pkg.directory, 'README.md', 256 * 1024);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ProtocolError('NOT_FOUND', 'Extension has no README');
        throw error;
      }
      return respond(res, 200, { extensionId: readme[1], packageVersion, markdown });
    }
    if (req.method === 'GET' && path === '/execution-status') return respond(res, 200, await authority.call('executionStatus', [], true));
    if (req.method === 'POST' && path === '/dispatch-control') {
      return respond(res, 200, await authority.call('dispatchControl', [validateDispatchControl(await publicBody(req))], true));
    }
    const extension = path.match(/^\/extensions\/([a-z][a-z0-9-]*\.[a-z][a-z0-9-]*)\/commands$/);
    if (req.method === 'POST' && extension) {
      const command = validateExtensionCommand(await publicBody(req));
      let pkg: ExtensionPackage | undefined;
      if (command.action === 'INSTALL' || command.action === 'UPGRADE') {
        guard(command.packageDigest, 'BAD_REQUEST', 'Package digest is required');
        pkg = await loadPackage(command.packageDigest, config.packages ?? {});
      }
      return respond(res, 200, await authority.call('extensionCommand', [extension[1], command, pkg], true));
    }
    throw new ProtocolError('NOT_FOUND', 'Management endpoint is unavailable');
  }

  async function business(req: IncomingMessage, res: ServerResponse, url: URL, path: string): Promise<void> {
    const method = req.method;
    const artifactPort = /^\/(uploads|artifact-versions)(\/|$)/.test(path);
    const devicePair = path.match(/^\/devices\/([^/]+)\/pair$/);
    if (method === 'POST' && devicePair) {
      const result = await authority.call('pair', [issueId(devicePair[1]), validatePair(await body(req)).pairCode], true);
      res.setHeader('X-Workspace-Epoch', (await authority.call('header', [], true)).epoch);
      return respond(res, 200, result);
    }
    const ingress = path.match(/^\/connectors\/([^/]+)\/ingress$/);
    if (method === 'POST' && ingress) {
      const id = issueId(ingress[1]);
      const token = config.channels?.[id]?.receiptToken;
      guard(token, 'UNAUTHENTICATED', 'Connector verification is unavailable');
      const { raw, json } = await readBody(req);
      const signature = 'sha256=' + createHmac('sha256', token).update(id + '\n').update(raw).digest('hex');
      guard(equal(header(req, 'x-personal-agent-signature'), signature), 'UNAUTHENTICATED', 'Connector signature is invalid');
      privateConfig.checkPublic(json);
      const { epoch } = await authority.call('header', [], true);
      res.setHeader('X-Workspace-Epoch', epoch);
      return respond(res, 200, await authority.call('ingress', [id, validateIngress(json)], true));
    }
    if (method === 'POST' && /^\/(workers|attempts|operations)\//.test(path) || artifactPort && bearer(req)) {
      const token = bearer(req);
      guard(token, 'UNAUTHENTICATED', 'A device credential is required');
      const device = await authority.call('device', [token], true);
      guard(device.kind === 'worker', 'FORBIDDEN', 'Device cannot act as a worker');
      const { epoch } = await authority.call('header', [], true);
      res.setHeader('X-Workspace-Epoch', epoch);
      if (artifactPort) return artifacts(req, res, path, device.id);
      return worker(req, res, path, { id: device.id, kind: 'device', generation: '1' });
    }
    const cookies = header(req, 'cookie')?.split(';').map(item => item.trim()).filter(item => item.startsWith('pa_session=')) ?? [];
    guard(cookies.length === 1 && equal(cookies[0].slice('pa_session='.length), config.sessionToken), 'UNAUTHENTICATED', 'Workspace session required');
    const { epoch } = await authority.call('header', [], true);
    res.setHeader('X-Workspace-Epoch', epoch);
    if (method !== 'GET') {
      guard(equal(header(req, 'origin'), config.origin) && equal(header(req, 'x-csrf-token'), config.csrfToken),
        'FORBIDDEN', 'Same-origin CSRF credential required');
      const requestEpoch = issueId(header(req, 'x-workspace-epoch'));
      if (artifactPort) return artifacts(req, res, path, workbenchDevice, requestEpoch);
      if (method === 'POST' && path === '/inputs') {
        const input = validateInput(await publicBody(req));
        return respond(res, 202, await authority.call('input', [workbenchDevice, input, requestEpoch], true));
      }
      if (method === 'POST' && path === '/commands') {
        const command = validateCommand(await publicBody(req));
        if ((command.type === 'input.resolve' || command.type === 'input.link') && typeof command.args.workspaceId === 'string') {
          guard(hasWorkspace(command.args.workspaceId), 'NOT_FOUND', 'Target workspace is unavailable');
        }
        const ref = command.type === 'connector.put' ? command.args.credentialRef as string | undefined : undefined;
        const pairCode = command.type === 'device.register' ? privateConfig.pairCode(config.workspaceId, command.commandId) : undefined;
        const binding = ref ? privateConfig.binding(config.workspaceId, ref) : undefined;
        const result = await authority.call('business', [command, requestEpoch, binding, pairCode ? hash(pairCode) : undefined], true);
        return respond(res, 200, pairCode ? { ...result, pairCode } : result);
      }
      const view = path.match(/^\/views\/([^/]+)$/);
      if (method === 'PUT' && view) {
        return respond(res, 200, await authority.call('focus', [workbenchDevice, issueId(view[1]), validateView(await publicBody(req)), requestEpoch], true));
      }
      throw new ProtocolError('NOT_FOUND', 'Write endpoint is unavailable');
    }
    if (artifactPort) return artifacts(req, res, path, workbenchDevice);
    if (path === '/changes') {
      const explicit = url.searchParams.get('after');
      const last = header(req, 'last-event-id');
      guard(!explicit || !last || explicit === last, 'BAD_REQUEST', 'Change stream cursors disagree');
      const [streamEpoch, seq, extra] = (explicit ?? last ?? '').split(':');
      issueId(streamEpoch);
      guard(seq && counter.test(seq) && !extra, 'BAD_REQUEST', 'Invalid change stream cursor');
      await stream.attach(res, streamEpoch, seq);
      return;
    }
    if (path === '/capabilities') return respond(res, 200, await authority.call('capabilities', []));
    if (path === '/ui-contributions' || path === '/ui-contributions/content') {
      return uiContribution(res, url, path.endsWith('/content'));
    }
    if (path === '/workbench') {
      const viewId = url.searchParams.get('viewId');
      const { eventItems, taskItems, recentChats, ...state } = await authority.call('workbench', [workbenchDevice, viewId ? issueId(viewId) : undefined]);
      return respond(res, 200, { ...state, eventItems: list('events::', eventItems), taskItems: list('tasks::', taskItems), recentChats: list('chats::', recentChats) });
    }
    const collection = path.match(/^\/collections\/(events|tasks|chats)$/)?.[1] as Collection | undefined;
    if (collection) {
      const filter = url.searchParams.get('filter') ?? undefined;
      const search = url.searchParams.get('q') ?? undefined;
      const valid: string[] = { events: ['unread', 'pending', 'closed'], tasks: ['active', 'recent', 'archived'], chats: [] }[collection];
      guard((filter === undefined || valid.includes(filter)) && (search === undefined || search.length <= 256), 'BAD_REQUEST', 'Invalid collection query');
      const namespace = `${collection}:${filter ?? ''}:${search ?? ''}`;
      return respond(res, 200, list(namespace, await authority.call('collection',
        [collection, position(namespace, url.searchParams.get('cursor'), maxListKey), size(url), filter, search])));
    }
    const input = path.match(/^\/inputs\/([^/]+)$/);
    if (input) return respond(res, 200, await authority.call(
      url.searchParams.get('include') === 'content' ? 'inputContent' : 'inputStatus', [issueId(input[1])]));
    const detail = path.match(/^\/scopes\/([^/]+)$/);
    if (detail) {
      const id = issueId(detail[1]);
      const namespace = `scope:${id}`;
      const { nextSeq, ...data } = await authority.call('scope', [id, position(namespace, url.searchParams.get('before'), maxListKey.seq), size(url)]);
      return respond(res, 200, { ...data, nextCursor: cursor(namespace, nextSeq) });
    }
    const chunks = path.match(/^\/turns\/([^/]+)\/chunks$/);
    if (chunks) {
      const id = issueId(chunks[1]);
      const namespace = `chunks:${id}`;
      const { nextSeq, ...data } = await authority.call('turnChunks', [id, position(namespace, url.searchParams.get('before'), maxListKey.seq), size(url)]);
      return respond(res, 200, { ...data, nextCursor: cursor(namespace, nextSeq) });
    }
    const task = path.match(/^\/tasks\/([^/]+)\/runs$/);
    const run = path.match(/^\/runs\/([^/]+)\/trace$/);
    if (task || run) {
      const id = issueId((task ?? run)![1]);
      const steps = run && url.searchParams.get('view') === 'steps';
      const namespace = `${task ? 'task' : steps ? 'run-steps' : 'run'}:${id}`;
      const { nextPosition, ...data } = await authority.call(task ? 'taskRuns' : steps ? 'runExecution' : 'runTrace',
        [id, position(namespace, url.searchParams.get('cursor'), Number.MAX_SAFE_INTEGER), size(url)]);
      const nextCursor = cursor(namespace, nextPosition);
      return respond(res, 200, { ...data, nextCursor: steps ? nextCursor ?? undefined : nextCursor });
    }
    throw new ProtocolError('NOT_FOUND', 'Read endpoint is unavailable');
  }

  async function uiContribution(res: ServerResponse, url: URL, content: boolean): Promise<void> {
    const query = url.searchParams;
    const target = { slot: query.get('slot'), objectId: query.get('objectId'), version: query.get('version') };
    guard(validateUiTarget(target), 'BAD_REQUEST', 'Invalid UI contribution target');
    if (!content) {
      const entries = await authority.call('uiContributions', [target]);
      const items: UiMount[] = entries.map(({ extensionId, contributionId, generation, expiresAt }) => {
        const key = { extensionId, contributionId, generation };
        return { ...target, ...key, expiresAt, src: `${scope}/ui-contributions/content?${new URLSearchParams({ ...target, ...key })}` };
      });
      return respond(res, 200, { items });
    }
    const entry = { extensionId: query.get('extensionId') ?? '', contributionId: query.get('contributionId') ?? '',
      generation: query.get('generation') ?? '' };
    const [mount] = await authority.call('uiContributions', [target, entry]);
    guard(mount, 'NOT_FOUND', 'UI contribution is unavailable');
    let html: string;
    try {
      const pkg = await loadPackage(mount.digest, config.packages ?? {});
      html = await readPackageText(pkg.directory, mount.file, 256 * 1024);
    } catch {
      throw new ProtocolError('UNAVAILABLE', 'UI contribution source is unavailable');
    }
    guard((await authority.call('uiContributions', [target, entry])).length, 'NOT_FOUND', 'UI contribution is unavailable');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'self'",
      'Referrer-Policy': 'no-referrer',
    }).end(html);
  }

  async function artifacts(req: IncomingMessage, res: ServerResponse, path: string, actor: string, epoch?: string): Promise<void> {
    guard(blobs, 'UNAVAILABLE', 'Artifact content storage is unavailable');
    if (req.method === 'POST' && path === '/uploads') {
      return respond(res, 200, await authority.call('beginUpload', [actor, validateUpload(await publicBody(req)), epoch]));
    }
    const upload = path.match(/^\/uploads\/([^/]+)\/(content|publish)$/);
    if (upload && req.method === 'PUT' && upload[2] === 'content') {
      const id = issueId(upload[1]);
      const expected = await authority.call('upload', [actor, id, epoch]);
      if (req.headers['content-length']) guard(Number(req.headers['content-length']) === expected.size, 'STATE_CONFLICT', 'Upload size differs');
      await blobs.upload(req, expected);
      await authority.call('uploadReceived', [actor, id, epoch]);
      return respond(res, 204);
    }
    if (upload && req.method === 'POST' && upload[2] === 'publish') {
      return respond(res, 200, await authority.call('publish', [actor, issueId(upload[1]), validatePublish(await publicBody(req)), epoch]));
    }
    const link = path.match(/^\/artifact-versions\/([^/]+)(\/content)?$/);
    if (link && req.method === 'GET') {
      const version = await authority.call('artifactVersion', [actor, issueId(link[1])]);
      if (link[2]) return blobs.download(res, version);
      return respond(res, 200, { ...version, versionId: version.id, createdAt: new Date(version.createdAt).toISOString() });
    }
    throw new ProtocolError('NOT_FOUND', 'Artifact endpoint is unavailable');
  }

  async function worker(req: IncomingMessage, res: ServerResponse, path: string, identity: WorkerIdentity): Promise<void> {
    const claim = path.match(/^\/workers\/([^/]+)\/claims$/);
    const attempt = path.match(/^\/attempts\/([^/]+)\/(renew|report|prepare-operation)$/);
    const operation = path.match(/^\/operations\/([^/]+)\/(dispatch|receipts)$/);
    let method: HostMethod;
    let extra: Record<string, string> = {};
    if (claim) {
      guard(issueId(claim[1]) === identity.id, 'FORBIDDEN', 'Cannot claim as another device');
      method = 'work.claim';
    } else if (attempt) {
      extra = { attemptId: issueId(attempt[1]) };
      method = attempt[2] === 'renew' ? 'work.renew' : attempt[2] === 'report' ? 'work.report' : 'work.prepareOperation';
    } else if (operation) {
      extra = { operationId: issueId(operation[1]) };
      method = operation[2] === 'dispatch' ? 'work.authorizeDispatch' : 'work.receipt';
    } else throw new ProtocolError('NOT_FOUND', 'Worker endpoint is unavailable');
    const input = hostRequests[method](mergeBody(await publicBody(req), extra));
    const value = await authority.call('hostCall', [identity, method, input], method === 'work.renew');
    if (method !== 'work.claim') return respond(res, 200, value);
    if (!value) return respond(res, 204);
    return respond(res, 200, workerClaim(value as WorkClaim));
  }

  return { handler, close: () => stream.close() };
}

async function serveStatic(path: string, res: ServerResponse, staticDirectory?: string): Promise<void> {
  guard(staticDirectory, 'NOT_FOUND', 'Workbench assets are unavailable');
  const root = await realpath(staticDirectory);
  let filename: string;
  try { filename = await realpath(resolve(root, '.' + (path === '/' ? '/index.html' : decodeURIComponent(path)))); }
  catch { throw new ProtocolError('NOT_FOUND', 'Workbench asset is unavailable'); }
  guard(filename.startsWith(root + sep), 'NOT_FOUND', 'Workbench asset is unavailable');
  const file = await stat(filename);
  guard(file.isFile(), 'NOT_FOUND', 'Workbench asset is unavailable');
  const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' }[extname(filename)] ?? 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': file.size, 'X-Content-Type-Options': 'nosniff' });
  createReadStream(filename).on('error', () => res.destroy()).pipe(res);
}
