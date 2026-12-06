import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, fstatSync, ftruncateSync, lstatSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { ProtocolError, counterPattern, uuidPattern } from '@personal-agent/protocol';

export type Mutation = { table: string; action: 'upsert' | 'delete'; row: Record<string, string | null> };
type Commit = { schemaVersion: 1; workspaceId: string; streamEpoch: string; commitSeq: string; changes: Mutation[] };
type SignedCommit = Commit & { checksum: string };
type Anchor = { start: number; end: number; commitSeq: string; streamEpoch: string; checksum: string };
type StateSnapshot = { schemaVersion: 1; workspaceId: string; anchor: Anchor; rows: Mutation[] };
type StagedCommit = { bytes: Buffer; commitSeq: string; streamEpoch: string; checksum: string };
const limit = 8 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const uuid = new RegExp(uuidPattern);
const counter = new RegExp(counterPattern);
const sha256 = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
function valid(condition: unknown): asserts condition {
  if (!condition) throw new ProtocolError('JOURNAL_CORRUPT', 'A complete workspace log record failed validation');
}

export class Journal {
  private readonly fd: number;
  private readonly snapshotPath: string;
  private readonly headPath: string;
  private anchor?: Anchor;

  constructor(private readonly directory: string, private readonly workspaceId: string, private readonly restoring = false) {
    const log = join(directory, 'events.jsonl');
    const present = lstatSync(log, { throwIfNoEntry: false });
    if (present && !present.isFile()) throw new ProtocolError('JOURNAL_UNAVAILABLE', 'Workspace log must be a regular file');
    this.fd = openSync(log, present ? 'r+' : 'wx+', 0o600);
    this.snapshotPath = join(directory, 'snapshot.json');
    this.headPath = join(directory, 'events.head.json');
    if (!present && process.platform !== 'win32') {
      try { syncDirectory(directory); }
      catch (error) { closeSync(this.fd); throw error; }
    }
  }

  close(): void { closeSync(this.fd); }

  private decode(line: Buffer): SignedCommit {
    let signed: SignedCommit;
    try { signed = JSON.parse(utf8.decode(line)) as SignedCommit; }
    catch { throw new ProtocolError('JOURNAL_CORRUPT', 'A complete workspace log line is invalid UTF-8 or JSON'); }
    valid(signed && typeof signed === 'object');
    const { checksum, ...commit } = signed;
    valid(commit.schemaVersion === 1 && commit.workspaceId === this.workspaceId && typeof commit.streamEpoch === 'string' &&
      uuid.test(commit.streamEpoch) && typeof commit.commitSeq === 'string' && counter.test(commit.commitSeq) &&
      Array.isArray(commit.changes) && commit.changes.length > 0 && checksum === sha256(commit));
    return signed;
  }

  snapshot(): StateSnapshot | undefined {
    try {
      const { checksum, ...snapshot } = JSON.parse(readFileSync(this.snapshotPath, 'utf8')) as StateSnapshot & { checksum: string };
      const { anchor } = snapshot;
      if (snapshot.schemaVersion !== 1 || snapshot.workspaceId !== this.workspaceId || checksum !== sha256(snapshot) ||
        !Array.isArray(snapshot.rows) || !anchor || !Number.isSafeInteger(anchor.start) || !Number.isSafeInteger(anchor.end) ||
        anchor.start < 0 || anchor.end - anchor.start < 2 || anchor.end - anchor.start > limit + 1) return;
      if (anchor.end > fstatSync(this.fd).size) {
        if (this.restoring) return;
        throw new ProtocolError('JOURNAL_TRUNCATED', 'Workspace log is shorter than its last verified snapshot');
      }
      const line = Buffer.alloc(anchor.end - anchor.start);
      if (readSync(this.fd, line, 0, line.length, anchor.start) !== line.length || line.at(-1) !== 10) return;
      const commit = this.decode(line.subarray(0, -1));
      if (commit.checksum === anchor.checksum && commit.commitSeq === anchor.commitSeq && commit.streamEpoch === anchor.streamEpoch) {
        return snapshot;
      }
    } catch (error) {
      if (error instanceof ProtocolError && error.code === 'JOURNAL_TRUNCATED') throw new ProtocolError('JOURNAL_CORRUPT', error.message);
      return;
    }
  }

  replay(apply: (commit: Commit) => void): void {
    const head = this.restoring ? undefined : this.readHead();
    const block = Buffer.allocUnsafe(64 * 1024);
    let fragments: Buffer[] = [];
    let sequence = 0n;
    let start = 0;
    let position = 0;
    let coveredHead = !head;
    while (true) {
      const read = readSync(this.fd, block, 0, block.length, position);
      if (!read) break;
      let consumed = 0;
      while (consumed < read) {
        const newline = block.subarray(0, read).indexOf(10, consumed);
        const end = newline === -1 ? read : newline;
        const bytes = position + end - start;
        valid(bytes <= limit);
        const fragment = block.subarray(consumed, end);
        if (newline === -1) {
          fragments.push(Buffer.from(fragment));
          break;
        }
        const record = this.decode(fragments.length ? Buffer.concat([...fragments, fragment], bytes) : fragment);
        valid(record.commitSeq === String(++sequence));
        const next = position + end + 1;
        if (head?.commitSeq === record.commitSeq) {
          valid(head.end === next && head.checksum === record.checksum);
          coveredHead = true;
        }
        apply(record);
        this.anchor = { start, end: next, commitSeq: record.commitSeq, streamEpoch: record.streamEpoch, checksum: record.checksum };
        start = next;
        fragments = [];
        consumed = end + 1;
      }
      position += read;
    }
    valid(coveredHead);
    if (start < position) {
      const tail = join(this.directory, `events.incomplete-${randomUUID()}.jsonl`);
      const saved = openSync(tail, 'wx', 0o600);
      try {
        for (const part of fragments) writeAll(saved, part);
        fsyncSync(saved);
      } finally { closeSync(saved); }
      if (process.platform !== 'win32') syncDirectory(this.directory);
      ftruncateSync(this.fd, start);
    }
    fsyncSync(this.fd);
    if (!this.restoring && this.anchor && this.anchor.checksum !== head?.checksum) this.writeHead(this.anchor);
  }

  stage(streamEpoch: string, changes: Mutation[]): StagedCommit {
    const commitSeq = String(BigInt(this.anchor?.commitSeq ?? '0') + 1n);
    const commit: Commit = { schemaVersion: 1, workspaceId: this.workspaceId, streamEpoch, commitSeq, changes };
    const checksum = sha256(commit);
    const bytes = Buffer.from(JSON.stringify({ ...commit, checksum }) + '\n');
    if (bytes.length > limit + 1) throw new ProtocolError('JOURNAL_COMMIT_TOO_LARGE', 'Workspace commit is too large');
    return { bytes, commitSeq, streamEpoch, checksum };
  }

  append({ bytes, commitSeq, streamEpoch, checksum }: StagedCommit): void {
    const start = this.anchor?.end ?? 0;
    writeAll(this.fd, bytes, start);
    fsyncSync(this.fd);
    const anchor = { start, end: start + bytes.length, commitSeq, streamEpoch, checksum };
    this.writeHead(anchor);
    this.anchor = anchor;
  }

  writeSnapshot(rows: Mutation[]): void {
    if (!this.anchor) return;
    const snapshot: StateSnapshot = { schemaVersion: 1, workspaceId: this.workspaceId, anchor: this.anchor, rows };
    writeAtomic(this.snapshotPath, Buffer.from(JSON.stringify({ ...snapshot, checksum: sha256(snapshot) }) + '\n'), this.directory);
  }

  private readHead(): Anchor | undefined {
    const present = lstatSync(this.headPath, { throwIfNoEntry: false });
    if (!present) return;
    valid(present.isFile() && present.size < 4096);
    let value: unknown;
    try { value = JSON.parse(readFileSync(this.headPath, 'utf8')); } catch { valid(false); }
    const head = value as { workspaceId: string; anchor: Anchor; checksum: string };
    valid(head && head.workspaceId === this.workspaceId && head.anchor &&
      typeof head.anchor.commitSeq === 'string' && counter.test(head.anchor.commitSeq) &&
      Number.isSafeInteger(head.anchor.end) && head.anchor.end > 0 &&
      head.checksum === sha256({ workspaceId: head.workspaceId, anchor: head.anchor }));
    return head.anchor;
  }

  private writeHead(anchor: Anchor): void {
    const head = { workspaceId: this.workspaceId, anchor };
    writeAtomic(this.headPath, Buffer.from(JSON.stringify({ ...head, checksum: sha256(head) }) + '\n'), this.directory);
  }
}

export function writeAtomic(path: string, content: Buffer, directory: string): void {
    const temp = path + '.' + randomUUID();
    try {
      const fd = openSync(temp, 'wx', 0o600);
      try {
        writeAll(fd, content);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temp, path);
      if (process.platform !== 'win32') syncDirectory(directory);
    } finally {
      try { unlinkSync(temp); } catch { /* A renamed snapshot has no temporary name. */ }
    }
}

export function syncDirectory(directory: string): void {
  const fd = openSync(directory, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeAll(fd: number, bytes: Buffer, position?: number): void {
  let offset = 0;
  while (offset < bytes.length) {
    const count = writeSync(fd, bytes, offset, bytes.length - offset, position === undefined ? null : position + offset);
    if (count <= 0) throw new Error('Workspace log write made no progress');
    offset += count;
  }
}
