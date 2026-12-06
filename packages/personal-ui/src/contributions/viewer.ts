import type { ClientScope, Focus, Ref } from '@personal-agent/client-sdk';
import { createHttpTransport } from '@personal-agent/client-sdk/http';
import { byId, button, element } from '../shell/dom.js';
import { Pages, id, reason, rows, str } from '../state/client.js';
import type { Client, Row } from '../state/client.js';
import { csv, markdown } from './content.js';
import { apiRoot, contribution } from './plugin.js';

export type Resource =
  | { kind: 'artifact'; versionId: string; artifactId?: string; title: string }
  | { kind: 'turn'; turnId: string; title: string }
  | { kind: 'run'; runId: string; revisionNo: string; title: string }
  | { kind: 'source'; workspaceId: string; inputId: string; title: string }
  | { kind: 'task'; taskId: string; version: string; title: string };

export function resourceKey(item: Resource) {
  switch (item.kind) {
    case 'artifact': return 'artifact:' + item.versionId;
    case 'turn': return 'turn:' + item.turnId;
    case 'run': return 'run:' + item.runId;
    case 'source': return 'source:' + item.workspaceId + ':' + item.inputId;
    case 'task': return 'task:' + item.taskId;
  }
}

export function viewer(client: Client, scope: ClientScope, quote: (ref: Ref, title: string) => void) {
  const panel = byId('inspector'), tabList = byId('inspector-tabs'), path = byId('resource-path');
  const content = byId('inspector-content'), quoteButton = byId<HTMLButtonElement>('quote-resource');
  const sourceTransport = createHttpTransport({ baseUrl: location.origin });
  let controller: AbortController | undefined;
  let refreshLog: (() => void) | undefined;

  function clear() {
    controller?.abort();
    controller = undefined;
    refreshLog = undefined;
    content.replaceChildren();
    quoteButton.hidden = true;
    quoteButton.onclick = null;
    path.textContent = '';
    tabList.replaceChildren();
    panel.hidden = true;
  }

  function open(item: Resource, tabs: readonly Resource[], focus: Focus, select: (item: Resource) => void, reveal: boolean) {
    clear();
    const current = controller = new AbortController();
    const { signal } = current;
    panel.hidden = false;
    const key = resourceKey(item);
    for (const tab of tabs) {
      const control = button(tab.title, () => select(tab));
      control.setAttribute('aria-pressed', String(key === resourceKey(tab)));
      tabList.append(control);
    }
    const plugin = element('div', 'plugin-region');
    plugin.hidden = true;
    const fallback = element('section', 'resource-enter');
    fallback.append(element('p', 'empty-list', '正在读取…'));
    content.append(fallback, plugin);
    path.textContent = item.title;
    if (reveal && panel.getBoundingClientRect().bottom > innerHeight + 4) panel.scrollIntoView({ block: 'nearest' });

    function mount(slot: string, object: Ref, version: string) {
      if (signal.aborted) return;
      const mounted = contribution(scope.workspaceId, plugin, () => { dispose?.(); mount(slot, object, version); });
      let dispose: (() => void) | undefined;
      void client.mount({ client: scope, focus, slot, object, objectVersion: version }, mounted.port, mounted.renderer, signal)
        .then(result => {
          if (result.kind === 'mounted') dispose = result.dispose;
          if (signal.aborted) dispose?.();
        });
    }

    async function artifact(request: Extract<Resource, { kind: 'artifact' }>) {
      const { versionId } = request;
      const result = await client.query({ key: 'artifact.version', args: { versionId } }, { signal });
      if (signal.aborted) return;
      if (result.kind !== 'ok') { fallback.replaceChildren(element('p', 'empty-list', reason(result))); return; }
      const meta = result.value.value;
      const artifactId = str(meta, 'artifactId');
      if (id(meta) !== versionId || !artifactId || (request.artifactId && artifactId !== request.artifactId)) {
        fallback.replaceChildren(element('p', 'empty-list', '产物版本归属不一致'));
        return;
      }
      const title = str(meta, 'title') ?? item.title;
      const mime = str(meta, 'mime') ?? 'application/octet-stream';
      const size = typeof meta.size === 'number' ? meta.size : Infinity;
      const ref = { kind: 'artifact', id: artifactId, versionId };
      path.textContent = title + ' · ' + versionId;
      path.title = path.textContent;
      quoteButton.hidden = false;
      quoteButton.onclick = () => { if (!signal.aborted) quote(ref, title); };
      const summary = element('div', 'data-view artifact-summary');
      const download = element('a', 'text-button', '下载原版本');
      download.href = apiRoot(scope.workspaceId) + '/artifact-versions/' + encodeURIComponent(versionId) + '/content';
      download.download = title;
      summary.append(element('h2', '', title), element('p', '', mime + (Number.isFinite(size) ? ' · ' + size + ' 字节' : '')), download);
      const preview = element('div', 'artifact-preview');
      fallback.replaceChildren(summary, preview);
      mount('artifact.preview', ref, versionId);

      const image = /^image\/(png|jpeg|webp|gif)$/.test(mime);
      const text = mime.startsWith('text/') || mime === 'application/json' || mime === 'application/markdown';
      const limit = image ? 2 * 1024 * 1024 : 256 * 1024;
      if (!(image || text) || size > limit) return;
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      let received = 0;
      const body = new WritableStream<Uint8Array>({
        write(chunk) {
          received += chunk.byteLength;
          if (received > limit) throw new Error('Preview exceeds budget');
          chunks.push(new Uint8Array(chunk));
        },
      });
      const downloaded = await client.download(versionId, body, { signal });
      if (signal.aborted) return;
      if (downloaded.kind !== 'ok') { preview.append(element('p', 'empty-list', '预览暂不可用')); return; }
      const blob = new Blob(chunks, { type: mime });
      if (image) {
        const img = element('img', 'artifact-image');
        const source = URL.createObjectURL(blob);
        img.alt = title;
        img.src = source;
        signal.addEventListener('abort', () => URL.revokeObjectURL(source), { once: true });
        preview.append(img);
        return;
      }
      const value = await blob.text();
      if (signal.aborted) return;
      preview.append(mime.includes('markdown') ? markdown(value) :
        mime === 'text/csv' ? csv(value) : element('pre', 'log-content', value));
    }

    async function details() {
      switch (item.kind) {
        case 'artifact': return artifact(item);
        case 'source': {
          const result = await sourceTransport.query({ ...scope, workspaceId: item.workspaceId },
            { key: 'input', args: { id: item.inputId, include: 'content' } }, AbortSignal.any([signal, AbortSignal.timeout(4500)]));
          if (signal.aborted) return;
          if (result.kind !== 'ok') { fallback.replaceChildren(element('p', 'empty-list', reason(result))); return; }
          const message = result.value.value;
          const original = element('section', 'document-page');
          original.append(element('h2', '', '原始消息'), element('p', '', str(message, 'text') ?? '原记录不可用'));
          for (const ref of rows(message.refs)) {
            original.append(element('p', 'resource-path', [str(ref, 'kind'), str(ref, 'id'), str(ref, 'versionId')].filter(Boolean).join(' · ')));
          }
          path.textContent = item.workspaceId + ' · ' + item.inputId;
          fallback.replaceChildren(original);
          break;
        }
        case 'task': {
          const result = await client.query({ key: 'task.runs', args: { id: item.taskId } }, { signal });
          if (signal.aborted) return;
          if (result.kind !== 'ok') { fallback.replaceChildren(element('p', 'empty-list', reason(result))); return; }
          const task = result.value.value.task;
          const box = element('section', 'data-view');
          box.append(element('h2', '', str(task, 'title') ?? item.title),
            element('p', '', [str(task, 'status'), '需求版本 ' + str(task, 'revisionNo'), '任务版本 ' + str(task, 'version')].join(' · ')));
          fallback.replaceChildren(box);
          if (str(task, 'version') === item.version) mount('task.detail', { kind: 'task', id: item.taskId }, item.version);
          break;
        }
        case 'turn':
        case 'run': {
          const turn = item.kind === 'turn';
          if (!turn) path.textContent = '需求版本 ' + item.revisionNo + ' · ' + item.runId;
          const query = { key: turn ? 'turn.chunks' : 'run.trace', args: { id: turn ? item.turnId : item.runId } };
          const makePages = () => new Pages(query, 'items', row => str(row, turn ? 'chunkSeq' : 'seq') ?? '', true);
          let pages = makePages();
          const log = element('section', 'log-content');
          const more = button('读取较早记录', () => { void load(true); });
          let readingOlder = false;
          const newEntries = button('读取最新记录', () => {
            if (pages.loading) return;
            readingOlder = false;
            newEntries.hidden = true;
            pages = makePages();
            void load(false);
          });
          newEntries.hidden = true;
          let needsHead = false;
          const update = () => {
            const entries = turn ? rows(pages.value?.operations) : pages.items;
            const list = element('ol', 'log-entries');
            for (const entry of entries) list.append(element('li', '', JSON.stringify(entry, null, 2)));
            if (!entries.length) list.append(element('li', '', pages.error || '暂无已提交的过程记录'));
            log.replaceChildren(element('h2', '', item.title), newEntries, list);
            if (turn && pages.items.length) {
              const fragments = pages.items.toReversed();
              const earlier = str(fragments[0], 'chunkSeq') !== '1' ? '…\n' : '';
              log.append(element('pre', '', earlier + fragments.map(row => str(row, 'text')).join('')));
            }
            if (pages.olderError) log.append(element('p', '', pages.olderError));
            more.hidden = !pages.cursor;
            log.append(more);
          };
          async function load(older: boolean) {
            if (pages.loading) {
              if (!older) needsHead = true;
              return;
            }
            if (older) readingOlder = true;
            more.disabled = true;
            const position = content.scrollTop;
            await pages.load(client, signal, older);
            if (signal.aborted) return;
            more.disabled = false;
            update();
            content.scrollTop = position;
            if (needsHead) {
              needsHead = false;
              void load(false);
            }
          }
          refreshLog = () => {
            if (readingOlder) newEntries.hidden = false;
            else void load(false);
          };
          fallback.replaceChildren(log);
          await load(false);
          break;
        }
      }
    }
    void details().catch(() => {
      if (!signal.aborted) fallback.replaceChildren(element('p', 'empty-list', '资源读取失败'));
    });
  }
  return { open, clear, refresh() { refreshLog?.(); } };
}
