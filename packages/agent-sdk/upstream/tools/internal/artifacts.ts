import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { ToolObservation } from '../../extension-protocol/observation.js';

const exec = promisify(execFile);
const outputLimit = 8 * 1024 * 1024;

export type Artifact = { path: string; operation: 'created' | 'modified'; attribution: 'exact' | 'shared' };
// observe 与 artifacts 一一对应：每个确实变化的文件都值得让用户看到。界面只在标签栏亮起，不抢焦点。
export type ArtifactReport = { artifacts: Artifact[]; observe: ToolObservation[] };
export type ArtifactWindow = { close(): Promise<ArtifactReport> };
type ToolCall = { name: string; arguments: string };
type Window = { start: number; end?: number; tool: 'file' | 'bash'; path?: string; digest?: string; tree?: string };

const fileTools = new Set(['write', 'edit']);
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
const splitPath = (path: string) => path.split(sep).join('/');

/**
 * Records files that a tool actually changed.
 *
 * File tools compare the target content digest before and after the call.
 * The shell tool compares private git trees taken before and after the call.
 * Ignored files are absent from those trees, so build output is not recorded.
 * A shell call outside a git worktree records nothing.
 */
export class ArtifactTracker {
  #cwd: string;
  #windows: Window[] = [];
  #worktree: { gitDir: string; objects: string; prefix: string } | null | undefined;
  #temp: string | undefined;
  #env: NodeJS.ProcessEnv | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #failure: string | undefined;

  constructor(cwd: string) { this.#cwd = resolve(cwd); }

  get failure() { return this.#failure; }

  async open(call: ToolCall): Promise<ArtifactWindow | undefined> {
    this.#failure = undefined;
    const tool = fileTools.has(call.name) ? 'file' : call.name === 'bash' ? 'bash' : undefined;
    if (!tool) return undefined;
    if (tool === 'bash' && !(await this.#repository())) return undefined;
    const window: Window = { start: Date.now(), tool };
    if (tool === 'file') {
      window.path = this.#relative(call.arguments);
      if (!window.path) return undefined;
      try { window.digest = await this.#digest(window.path); } catch (error) { this.#failure = reason(error); return undefined; }
    } else {
      window.tree = await this.#tree();
      if (!window.tree) return undefined;
    }
    this.#windows.push(window);
    return { close: async () => await this.#close(window) };
  }

  async #close(window: Window): Promise<ArtifactReport> {
    window.end = Date.now();
    try {
      const artifacts = window.tool === 'file' ? await this.#file(window) : await this.#bash(window);
      const observe: ToolObservation[] = artifacts.map(artifact => ({ id: artifact.path, kind: 'file', title: artifact.path.slice(artifact.path.lastIndexOf('/') + 1), path: artifact.path, present: 'manual', focus: 'keep', operation: artifact.operation, attribution: artifact.attribution }));
      return { artifacts, observe };
    }
    catch (error) { this.#failure = reason(error); return { artifacts: [], observe: [] }; }
  }

  async #file(window: Window): Promise<Artifact[]> {
    const digest = await this.#digest(window.path!);
    if (!digest || digest === window.digest) return [];
    return [{ path: window.path!, operation: window.digest ? 'modified' : 'created', attribution: this.#shared(window) ? 'shared' : 'exact' }];
  }

  async #bash(window: Window): Promise<Artifact[]> {
    const tree = await this.#tree();
    if (!tree) return [];
    const changed = await this.#changed(window.tree!, tree);
    const attribution = this.#shared(window) ? 'shared' : 'exact';
    return changed.map(item => ({ ...item, attribution }));
  }

  async #changed(before: string, after: string): Promise<Array<{ path: string; operation: 'created' | 'modified' }>> {
    const repository = (await this.#repository())!;
    const { stdout } = await exec('git', ['-C', this.#cwd, 'diff-tree', '-r', '-z', '--no-renames', '--raw', before, after], { env: this.#env, maxBuffer: outputLimit });
    const fields = stdout.split('\0'), artifacts = [];
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const header = fields[index].split(' '), path = fields[index + 1], status = header[4], oldOid = header[2], newOid = header[3];
      if (status === 'D' || !path.startsWith(repository.prefix) || (status === 'M' && oldOid === newOid)) continue;
      const local = path.slice(repository.prefix.length);
      if (!local || !(await this.#fileExists(local))) continue;
      artifacts.push({ path: splitPath(local), operation: status === 'A' ? 'created' : 'modified' } as const);
    }
    return artifacts.sort((left, right) => left.path.localeCompare(right.path));
  }

  async #fileExists(path: string) {
    try { return (await stat(resolve(this.#cwd, path))).isFile(); }
    catch { return false; }
  }

  async #tree(): Promise<string | undefined> {
    return await this.#serial(async () => {
      try {
        await this.#prepare();
        await exec('git', ['-C', this.#cwd, 'add', '--all', '--ignore-errors'], { env: this.#env, maxBuffer: outputLimit });
        const { stdout } = await exec('git', ['-C', this.#cwd, 'write-tree'], { env: this.#env, maxBuffer: outputLimit });
        return stdout.trim();
      } catch (error) {
        this.#failure = reason(error);
        return undefined;
      }
    });
  }

  async #prepare() {
    if (this.#temp) return;
    const repository = (await this.#repository())!;
    this.#temp = await mkdtemp(join(tmpdir(), 'hi-artifacts-'));
    const objects = join(this.#temp, 'objects');
    await mkdir(objects);
    await copyFile(join(repository.gitDir, 'index'), join(this.#temp, 'index')).catch(() => {});
    this.#env = {
      ...process.env,
      GIT_INDEX_FILE: join(this.#temp, 'index'),
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: repository.objects,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0'
    };
  }

  async #repository() {
    if (this.#worktree !== undefined) return this.#worktree ?? undefined;
    try {
      const { stdout } = await exec('git', ['-C', this.#cwd, 'rev-parse', '--absolute-git-dir', '--show-prefix', '--path-format=absolute', '--git-path', 'objects'], { maxBuffer: outputLimit });
      const [gitDir, prefix = '', objects = ''] = stdout.split('\n');
      this.#worktree = { gitDir: gitDir.trim(), objects: objects.trim(), prefix: prefix.trim() };
    } catch { this.#worktree = null; }
    return this.#worktree ?? undefined;
  }

  #relative(arguments_: string): string | undefined {
    const path = JSON.parse(arguments_).path;
    if (typeof path !== 'string') return undefined;
    const local = relative(this.#cwd, resolve(this.#cwd, path));
    if (!local || local.startsWith('..') || isAbsolute(local)) return undefined;
    return splitPath(local);
  }

  async #digest(path: string | undefined): Promise<string | undefined> {
    if (!path) return undefined;
    try { return createHash('sha256').update(await readFile(resolve(this.#cwd, path))).digest('hex'); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'EISDIR') return undefined; throw error; }
  }

  #shared(window: Window) {
    return this.#windows.some(other => other !== window && other.start <= window.end! && (other.end ?? Infinity) >= window.start);
  }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => {});
    return run;
  }

  async dispose() {
    if (this.#temp) await rm(this.#temp, { recursive: true, force: true });
  }
}
