import type { Ref } from '@personal-agent/client-sdk';
import type { Resource } from '../contributions/viewer.js';
import { Pages, object, rows, str, strings } from '../state/client.js';
import type { Row } from '../state/client.js';
import { arrange, button, byId, element } from './dom.js';

export type Anchor = { recordId: string; offsetPx: number };
export type SendRow = { inputId: string; text: string; status: string; boundScopeId?: string;
  linkedElsewhere?: boolean; linkState?: string; resolutionIssue?: string; refs: readonly Ref[] };
type Options = {
  read: (key: string, identity: string, more?: boolean) => Pages;
  show: (item: Resource) => void;
  expanded: Set<string>;
  save: () => void;
  more: () => void;
  open: (scopeId: string) => void;
  resolve: (inputId: string) => void;
};

const scroll = byId('conversation-scroll');
const body = byId('timeline');
const latest = byId('latest');
const statuses: Record<string, string> = {
  QUEUED: '排队中', RUNNING: '运行中', ACTIVE: '进行中', COMPLETED: '已完成', SUCCEEDED: '已完成',
  FAILED: '失败', STOPPED: '已停止', WAITING: '等待中', WAITING_USER: '等待确认', PAUSED: '已暂停',
  CANCELLED: '已取消', CANCEL_REQUESTED: '正在取消', RECONCILE: '效果待核对', UNKNOWN: '效果待核对',
  RECEIVED: '已受理，正在归属', SENDING: '正在发送', VERIFYING: '正在核对受理回执',
  CONFIRMED: '已受理', NEEDS_REVIEW: '请核对原请求', REJECTED: '发送失败', NEEDS_TARGET: '请选择消息归属',
  BOUND: '已归属', INFORMATIONAL: '信息', PENDING: '待处理', HANDLED: '已处理', DISMISSED: '已忽略',
  EXPIRED: '已到期', PREPARED: '待派发', DISPATCHED: '已派发', WAIT_EXTERNAL: '等待外部结果',
  RESOLVED: '已核对', APPLIED: '已产生效果', NONE: '未产生效果',
  MODEL_CONFIGURATION_CHANGED: '模型已切换，请重新发送',
};
export const label = (value?: string) => value ? statuses[value] ?? value : '';

export function anchor(): Anchor | undefined {
  const top = scroll.getBoundingClientRect().top;
  for (const node of body.querySelectorAll<HTMLElement>('[data-record-id]')) {
    const rect = node.getBoundingClientRect();
    if (rect.bottom > top) return { recordId: node.dataset.recordId!, offsetPx: rect.top - top };
  }
}
const nearBottom = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 70;
export const bottom = () => { scroll.scrollTop = scroll.scrollHeight; latest.hidden = true; };
export const readingAnchor = () => nearBottom() ? undefined : anchor();
export function restoreAnchor(position: Anchor) {
  const node = body.querySelector<HTMLElement>('[data-record-id="' + CSS.escape(position.recordId) + '"]');
  if (!node) return false;
  scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top - position.offsetPx;
  return true;
}

export function timeline(options: Options) {
  const nodes = new Map<string, { node: HTMLElement; signature: string }>();
  const visible = new Set<string>();
  let activeTurn: string | undefined;
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const node = entry.target as HTMLElement;
      if (!entry.isIntersecting || !node.isConnected) continue;
      visible.add(node.dataset.recordId!);
      observer.unobserve(node);
      options.save();
    }
  }, { root: scroll, rootMargin: '220px' });

  function cached(key: string, create: () => HTMLElement, signature: string, update: (node: HTMLElement) => void) {
    let entry = nodes.get(key);
    if (!entry) {
      entry = { node: create(), signature: '' };
      nodes.set(key, entry);
    }
    if (entry.signature !== signature) {
      update(entry.node);
      entry.signature = signature;
    }
    return entry.node;
  }

  function process(key: string, title: string, details: () => HTMLElement, signature: string) {
    return cached(key, () => {
      const node = element('details', 'activity');
      node.open = options.expanded.has(key);
      node.append(element('summary'), element('div'));
      node.ontoggle = () => {
        if (!node.isConnected || options.expanded.has(key) === node.open) return;
        if (node.open) options.expanded.add(key);
        else options.expanded.delete(key);
        options.save();
      };
      return node;
    }, signature + ':' + options.expanded.has(key), node => {
      node.firstElementChild!.textContent = title;
      if (options.expanded.has(key)) {
        const detail = node.lastElementChild!;
        const focus = detail.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.control : undefined;
        detail.replaceChildren(details());
        if (focus) detail.querySelector<HTMLElement>('[data-control="' + CSS.escape(focus) + '"]')?.focus({ preventScroll: true });
      }
    });
  }

  function file(versionId: string, artifactId?: string) {
    const control = button('产物版本 · ' + versionId.slice(0, 8),
      () => options.show({ kind: 'artifact', versionId, artifactId, title: '产物 · ' + versionId.slice(0, 8) }), 'file-link');
    control.dataset.control = versionId;
    return control;
  }

  function refs(items: readonly Ref[]) {
    const links = element('div', 'file-links');
    for (const ref of items) {
      if (ref.kind === 'artifact' && ref.versionId) links.append(file(ref.versionId, ref.id));
      else links.append(element('small', '', ref.kind + ' · ' + ref.id));
    }
    return links;
  }

  function received(id: string, text: string, pending: SendRow | undefined, input?: Row, source?: Resource) {
    const signature = JSON.stringify([text, pending, input, source]);
    return cached(id, () => {
      const node = element('article', 'message user enter');
      node.dataset.recordId = id;
      return node;
    }, signature, node => {
      const block = element('div', 'message-body');
      block.append(element('div', 'bubble', text));
      const references = pending?.refs ?? rows(input?.refs).flatMap((row): Ref[] => {
        const kind = str(row, 'kind'), id = str(row, 'id');
        return kind && id ? [{ kind, id, versionId: str(row, 'versionId') }] : [];
      });
      if (references.length) block.append(refs(references));
      if (source) block.append(button('查看原话', () => options.show(source), 'text-button'));
      if (pending) {
        const state = element('div', 'message-meta', pending.linkedElsewhere ? '已归属到其他工作空间' :
          pending.linkState === 'PENDING' ? '等待目标工作空间确认' :
          pending.linkState === 'TARGET_UNAVAILABLE' ? '目标工作空间的原记录不可用' : label(pending.status));
        if (pending.status === 'NEEDS_TARGET' && pending.linkState !== 'PENDING') {
          state.append(button('选择归属', () => options.resolve(id), 'text-button'));
        }
        if (pending.boundScopeId) state.append(button('打开归属', () => options.open(pending.boundScopeId!), 'text-button'));
        if (pending.resolutionIssue) state.append(element('span', '', ' · ' + pending.resolutionIssue));
        block.append(state);
      }
      node.replaceChildren(block);
    });
  }

  function reply(id: string, summary: string, page: Pages | undefined, live: Map<string, string> | undefined) {
    const signature = JSON.stringify([summary, page?.value, page?.items, page?.cursor, page?.error, [...live ?? []]]);
    return cached(id, () => {
      const node = element('article', 'message enter');
      node.dataset.recordId = id;
      const icon = element('span', 'agent-icon', '✦');
      icon.setAttribute('aria-hidden', 'true');
      const block = element('div', 'message-body');
      block.append(element('div', 'bubble'), element('div', 'message-meta'), element('div', 'file-links'));
      node.append(icon, block);
      return node;
    }, signature, node => {
      const block = node.lastElementChild!;
      const bubble = block.children[0];
      const prior = new Map([...bubble.querySelectorAll<HTMLElement>('[data-chunk]')].map(fragment => [fragment.dataset.chunk!, fragment]));
      const parts = new Map([...prior].map(([seq, fragment]) => [seq, fragment.textContent ?? '']));
      for (const row of page?.items ?? []) {
        const seq = str(row, 'chunkSeq'), text = str(row, 'text');
        if (seq && text !== undefined) parts.set(seq, text);
      }
      for (const [seq, text] of live ?? []) parts.set(seq, text);
      const status = str(page?.value, 'status') ?? (['QUEUED', 'RUNNING', 'STOPPED', 'FAILED'].includes(summary) ? summary : '');
      const ordered = [...parts].sort(([a], [b]) => BigInt(a) < BigInt(b) ? -1 : 1);
      if (ordered.length) {
        const displayed: HTMLElement[] = [];
        let next = 1n;
        for (const [seq, text] of ordered) {
          if (BigInt(seq) > next) {
            const gap = element('span', 'stream-gap', ' … ');
            gap.setAttribute('aria-label', '较早回复尚未加载');
            displayed.push(gap);
          }
          const fragment = prior.get(seq) ?? element('span', 'stream-fragment', text);
          fragment.dataset.chunk = seq;
          displayed.push(fragment);
          next = BigInt(seq) + 1n;
        }
        arrange(bubble as HTMLElement, displayed);
      } else {
        bubble.textContent = status === summary ? '' : summary;
      }
      const statusLine = block.children[1];
      statusLine.textContent = [label(status), label(str(object(page?.value?.failure), 'code')), page?.error || page?.olderError].filter(Boolean).join(' · ');
      if (page?.cursor) statusLine.append(button('读取较早回复', () => { options.read('turn.chunks', id, true); }, 'text-button'));
      block.children[2].replaceChildren(...strings(page?.value?.artifactVersionIds).map(version => file(version)));
    });
  }

  function render(page: Pages | undefined, task: Pages | undefined, pending: readonly SendRow[],
    live: ReadonlyMap<string, Map<string, string>>, position?: Anchor, emptyText = '描述你想做的事。') {
    const old = anchor();
    const follow = !position && nearBottom();
    const children: HTMLElement[] = [];
    const shown = new Set<string>();
    activeTurn = undefined;
    let queued: string | undefined;
    if (page?.cursor) {
      children.push(cached('older', () => button('读取较早消息', options.more, 'text-button'), 'older', () => {}));
    }
    if (page?.error || page?.olderError) children.push(element('p', 'empty-list', page.error || page.olderError));
    const observation = object(page?.value?.event);
    if (observation) {
      const reference = str(observation, 'payloadRef');
      const occurred = str(observation, 'occurredAt');
      const related = rows(page?.value?.relatedTasks);
      children.push(cached('observation', () => element('section', 'event-observation data-view'),
        JSON.stringify([observation, related]), node => {
          node.replaceChildren(element('h2', '', '原始事件'));
          if (occurred) node.append(element('time', '', new Date(occurred).toLocaleString('zh-CN')));
          if (reference) node.append(element('p', '', reference));
          for (const item of related) {
            const scopeId = str(item, 'scopeId');
            if (scopeId) node.append(button(str(item, 'title') ?? '关联任务', () => options.open(scopeId), 'text-button'));
          }
        }));
    }
    for (const row of (page?.items ?? []).toReversed()) {
      const id = str(row, 'recordId');
      if (!id || shown.has(id)) continue;
      shown.add(id);
      const type = str(row, 'kind');
      const summary = str(row, 'summary') ?? '';
      const ref = object(row.contentRef);
      if (type === 'turn') {
        const expanded = options.expanded.has('turn:' + id);
        const detail = visible.has(id) || expanded ? options.read('turn.chunks', id) : undefined;
        const node = reply(id, summary, detail, live.get(id));
        const status = str(detail?.value, 'status') ?? summary;
        if (status === 'RUNNING') activeTurn = id;
        if (status === 'QUEUED') queued = id;
        children.push(node);
        if (!detail) observer.observe(node);
        const operations = rows(detail?.value?.operations);
        children.push(process('turn:' + id, operations.length ? '工具过程 · ' + operations.length : '查看执行记录', () => {
          const detail = element('div');
          const steps = element('ul', 'process-steps');
          for (const step of operations) {
            const effect = str(step, 'effect');
            const parts = [label(str(step, 'status')), label(str(step, 'outcome')), label(effect), str(step, 'externalRef')];
            const record = element('li', '', [str(step, 'callRef') ?? str(step, 'operationId'), ...parts].filter(Boolean).join(' · '));
            for (const receipt of rows(step.receiptEvidence)) {
              const evidence = str(receipt, 'evidenceRef');
              const generation = str(receipt, 'dispatchGeneration');
              if (evidence) record.append(element('small', '', ['回执', generation && '代次 ' + generation,
                label(str(receipt, 'outcome')), label(str(receipt, 'effect')), evidence].filter(Boolean).join(' · ')));
            }
            steps.append(record);
          }
          if (!operations.length) steps.append(element('li', '', '暂无已提交的工具记录'));
          const log = button('打开回合日志', () => options.show({ kind: 'turn', turnId: id, title: '回合日志' }), 'text-button');
          log.dataset.control = 'turn-log';
          detail.append(steps, log);
          return detail;
        }, JSON.stringify(detail?.value?.operations ?? [])));
      } else if (type === 'input' || type === 'input.link') {
        const inputId = str(ref, 'inputId') ?? id;
        const workspaceId = str(ref, 'workspaceId');
        const input = visible.has(id) && !workspaceId ? options.read('input', inputId).value : undefined;
        const node = received(id, str(input, 'text') ?? (summary || '关联原话'), undefined, input,
          workspaceId ? { kind: 'source', inputId, workspaceId, title: '原始消息' } : undefined);
        if (!visible.has(id)) observer.observe(node);
        children.push(node);
      } else {
        children.push(cached(id, () => {
          const entry = element('p', 'activity', summary || label(type));
          entry.dataset.recordId = id;
          return entry;
        }, 'record', () => {}));
      }
    }
    for (const entry of pending) if (!shown.has(entry.inputId)) children.push(received(entry.inputId, entry.text, entry));

    for (const run of task?.items ?? []) {
      const runId = str(run, 'runId'), revisionNo = str(run, 'revisionNo');
      if (!runId || !revisionNo) continue;
      const key = 'run:' + runId;
      const trace = options.expanded.has(key) ? options.read('run.trace', runId) : undefined;
      children.push(process(key, '执行过程 · 需求版本 ' + revisionNo + ' · ' + label(str(run, 'status')), () => {
        const detail = element('div');
        const list = element('ul', 'process-steps');
        const byStep = new Map<string, { work?: Row; operation?: Row }>();
        const versions = new Set<string>();
        for (const row of trace?.items ?? []) {
          const step = str(row, 'stepId');
          if (step) {
            const states = byStep.get(step) ?? {};
            if (row.kind === 'operation.changed') states.operation ??= row;
            else states.work ??= row;
            byStep.set(step, states);
          }
          for (const version of strings(row.outputVersionIds)) versions.add(version);
        }
        for (const [step, { work, operation }] of byStep) {
          const workData = object(work?.data), operationData = object(operation?.data);
          list.append(element('li', '', [str(work ?? operation, 'stepKey') ?? step, label(str(workData, 'state')),
            label(str(operationData, 'status')), label(str(operationData, 'effect')),
            str(operationData, 'evidenceRef') ?? str(operationData, 'externalRef')].filter(Boolean).join(' · ')));
        }
        if (!byStep.size) list.append(element('li', '', trace?.error || '暂无已提交的步骤记录'));
        const log = button('打开执行日志', () => options.show({ kind: 'run', runId, revisionNo, title: '执行日志 · v' + revisionNo }), 'text-button');
        log.dataset.control = 'run-log';
        detail.append(list, log, ...[...versions].map(version => file(version)));
        if (trace?.cursor) {
          const more = button('读取较早步骤', () => { options.read('run.trace', runId, true); }, 'text-button');
          more.dataset.control = 'more-trace';
          detail.append(more);
        }
        return detail;
      }, JSON.stringify([run.status, trace?.items, trace?.error, trace?.cursor])));
    }
    if (task?.cursor) children.push(cached('more-runs',
      () => button('读取较早执行', () => { options.read('task.runs', str(task.value?.task, 'id')!, true); }, 'text-button'),
      'more-runs', () => {}));
    if (!children.length) {
      const empty = element('div', 'empty');
      empty.append(element('h2', '', page && !page.value ? '正在读取…' : '暂无消息'), element('p', '', emptyText));
      children.push(empty);
    }
    activeTurn ??= queued;
    arrange(body, children);
    const keep = new Set(children);
    for (const [key, entry] of nodes) if (!keep.has(entry.node)) nodes.delete(key);
    if (position && restoreAnchor(position)) return true;
    if (follow) bottom();
    else if (old) restoreAnchor(old);
    latest.hidden = nearBottom();
    return !position;
  }

  return { render, activeTurn: () => activeTurn, close() { observer.disconnect(); nodes.clear(); body.replaceChildren(); } };
}
