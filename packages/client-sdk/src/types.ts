export type Cursor = Readonly<{ streamEpoch: string; seq: string }>;
export type ClientScope = Readonly<{
  principalKey: string; authorizationGeneration: string; workspaceId: string; viewId: string;
}>;
export type Focus = Readonly<{ scopeId: string | null; focusSeq: string }>;
export type Ref = Readonly<{ kind: string; id: string; versionId?: string }>;
export type Input = Readonly<{
  inputId: string; text: string; refs: readonly Ref[];
  target?: { scopeId: string; taskId?: string; expectedVersion?: string };
}>;
export type Command = Readonly<{
  commandId: string; type: string; targetId?: string; expectedVersion?: string; args: unknown;
}>;
export type InputReceipt = Readonly<{
  inputId: string; status: 'RECEIVED' | 'NEEDS_TARGET' | 'BOUND'; receivedSeq: string;
  boundScopeId?: string; boundTaskId?: string; boundWorkspaceId?: string;
}>;
export type CommandReceipt = Readonly<{
  commandId: string; status: 'APPLIED' | 'ACCEPTED'; targetId?: string; version?: string; changeSeq?: string;
  linkId?: string; pairCode?: string;
}>;
export type Pending = Readonly<{ scope: ClientScope; streamEpoch?: string } & (
  | { kind: 'input'; input: Input; focus: Focus }
  | { kind: 'command'; command: Command }
)>;
export type PendingInput = Extract<Pending, { kind: 'input' }>;
export type PendingCommand = Extract<Pending, { kind: 'command' }>;

export type Query = Readonly<{
  key: string; args: Readonly<Record<string, unknown>>; objectKey?: string;
  cursor?: string; limit?: number;
}>;
export type Snapshot<T> = Readonly<{ streamEpoch: string; asOfSeq: string; value: T; nextCursor?: string | null }>;
export type Change<T> = Readonly<{
  seq: string; kind: string; objectId: string; scopeId?: string; version?: string; data: T;
}>;
export type StreamFrame<T> =
  | { kind: 'opened' }
  | { kind: 'change'; cursor: Cursor; change: Change<T> }
  | { kind: 'reset-required' }
  | { kind: 'too-large' }
  | { kind: 'closed'; reason: 'unavailable' | 'unauthenticated' | 'forbidden'; retryAfterMs?: number };
export type ServerResult<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'rejected'; code: string; currentVersion?: string }
  | { kind: 'unavailable'; retryAfterMs?: number }
  | { kind: 'unknown'; retryAfterMs?: number };

export interface ClientPort<Board, Page, Delta> {
  workbench(scope: ClientScope, signal: AbortSignal): Promise<ServerResult<Snapshot<Board>>>;
  query(scope: ClientScope, request: Query, signal: AbortSignal, floor?: Cursor): Promise<ServerResult<Snapshot<Page>>>;
  submitInput(pending: PendingInput, signal: AbortSignal): Promise<ServerResult<InputReceipt>>;
  inputStatus(scope: ClientScope, inputId: string, signal: AbortSignal): Promise<ServerResult<InputReceipt>>;
  command(pending: PendingCommand, signal: AbortSignal): Promise<ServerResult<CommandReceipt>>;
  reportFocus(scope: ClientScope, focus: Focus, signal: AbortSignal, streamEpoch?: string): Promise<ServerResult<Focus & { expiresAt?: string }>>;
  openChanges(scope: ClientScope, after: Cursor, signal: AbortSignal): AsyncIterable<StreamFrame<Delta>>;
  download?(scope: ClientScope, versionId: string, sink: WritableStream<Uint8Array>, signal: AbortSignal): Promise<ServerResult<void>>;
  queryObjectKey?(query: Query): string | undefined;
  affectsQuery?(query: Query, change: Change<Delta>, snapshot?: Snapshot<Page>): boolean;
  mergeQuery?(query: Query, snapshot: Snapshot<Page>, changes: readonly Change<Delta>[]): Snapshot<Page> | undefined;
}

export interface PendingStore {
  load(scope: ClientScope): Promise<readonly Pending[]>;
  /** Atomically upsert by principal, workspace, request kind and request ID. */
  put(request: Pending): Promise<void>;
  remove(request: Pending): Promise<void>;
}

export type Connection = 'IDLE' | 'RESTORING' | 'CATCHING_UP' | 'LIVE' | 'BACKOFF' | 'PAUSED';
export type Submission = 'QUEUED' | 'SENDING' | 'VERIFYING' | 'CONFIRMED' | 'REJECTED' | 'NEEDS_REVIEW';
export type ClientNotice<Board, Delta, Page = unknown> =
  | { kind: 'connection'; state: Connection }
  | { kind: 'workbench'; snapshot: Snapshot<Board> }
  | { kind: 'query'; query: Query; focus: Focus; result: ServerResult<Snapshot<Page>> }
  | { kind: 'changes'; items: readonly Change<Delta>[]; appliedThrough: Cursor }
  | { kind: 'invalidated'; code: string; objectKey?: string; query?: Query }
  | { kind: 'sync-error'; code: string }
  | { kind: 'submission'; request: Pending; state: Submission; code?: string; receipt?: InputReceipt | CommandReceipt };

export type MountScope = Readonly<{
  client: ClientScope; focus: Focus; slot: string; object: Ref; objectVersion?: string;
}>;
export type Contribution = Readonly<{
  id: string; revision: string; slot: string; mode: 'declarative' | 'isolated';
  contentRef: string; queries: readonly string[]; commands: readonly string[];
}>;
export interface UiPort {
  resolve(scope: MountScope, signal: AbortSignal): Promise<ServerResult<readonly Contribution[]>>;
}
export interface UiBridge {
  query(request: Omit<Query, 'objectKey'>, signal?: AbortSignal): Promise<ServerResult<unknown>>;
  command(request: Readonly<{ type: string; args: unknown }>): Promise<Submission>;
}
export interface Renderer {
  mount(contribution: Contribution, bridge: UiBridge, signal: AbortSignal): Promise<() => void>;
}
export type MountResult = { kind: 'mounted'; dispose: () => void } | { kind: 'fallback'; code: string };
export type ClientLimits = Readonly<{
  reads: number; queuedReads: number; cacheEntries: number; cacheBytes: number; pendingEntries: number;
  pendingBytes: number; changeEntries: number; changeBytes: number; batchEntries: number; batchMs: number;
  retries: number;
}>;
export type ClientStats = Readonly<{
  activeReads: number; queuedReads: number; cacheEntries: number; cacheBytes: number;
  pendingEntries: number; pendingBytes: number; bufferedChanges: number; bufferedChangeBytes: number;
  peakReads: number; peakQueuedReads: number; peakCacheEntries: number; peakCacheBytes: number;
  peakBufferedChanges: number; peakBufferedChangeBytes: number; reconnects: number; overflows: number;
}>;
export type ReadOptions = Readonly<{ signal?: AbortSignal; priority?: 'visible' | 'prefetch' }>;
export type ScopedCommand = Readonly<{ args: unknown; expectedVersion?: string }>;
export type ClientOptions<Board, Page, Delta> = {
  transport: ClientPort<Board, Page, Delta>;
  pendingStore?: PendingStore;
  limits?: Partial<ClientLimits>;
  controlCommands?: readonly string[];
  focusQuery?: (focus: Focus) => Query | undefined;
  mountCommands?: Readonly<Record<string, (args: unknown, scope: MountScope) => ScopedCommand | undefined>>;
};
