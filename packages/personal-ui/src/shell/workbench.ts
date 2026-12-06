import type { ClientScope, Command, Focus, InputReceipt, Ref } from '@personal-agent/client-sdk';
import type { HostWorkbench } from '@personal-agent/client-sdk/http';
import { Pages, connect, id, reason, rows, scopeQuery, str, uuid } from '../state/client.js';
import type { Row } from '../state/client.js';
import { deviceState } from '../state/storage.js';
import { resourceKey, viewer } from '../contributions/viewer.js';
import type { Resource } from '../contributions/viewer.js';
import { arrange, button, byId, element } from './dom.js';
import { anchor, bottom, label, readingAnchor, timeline } from './timeline.js';
import type { Anchor, SendRow } from './timeline.js';

type Target = { key: string; scopeId: string | null; title?: string; kind?: string; taskId?: string; eventId?: string };
type Quoted = Ref & { title: string };
type ViewPrefs = { text: string; refs: Quoted[]; expanded: string[]; anchor?: Anchor; selected?: Resource; tabs?: Resource[];
  editRevision?: number };
type Sending = SendRow & { origin: string; focusSeq: string; viewId: string; boundWorkspaceId?: string };
type Shelf = 'events' | 'tasks' | 'chats';
type Screen = ReturnType<typeof screenFor>;

const blank = (): Target => ({ key: 'draft:' + crypto.randomUUID(), scopeId: null });
const sentKey = (scope: ClientScope) => 'sends:' + scope.authorizationGeneration;
const forScope = (scopeId: string): Target => ({ key: 'scope:' + scopeId, scopeId });
const shelfNames = { events: '事件', tasks: '任务', chats: '对话' };
const kinds: Record<string, string> = { chat: '普通会话', event: '事件对话', task: '用户任务' };

function screenFor(target: Target, prefs: ViewPrefs) {
  return { target, prefs, stop: new AbortController(),
    page: target.scopeId ? new Pages(scopeQuery(target.scopeId), 'timeline', row => str(row, 'recordId') ?? '', true) : undefined,
    reads: new Map<string, Pages>(), dirty: new Set<Pages>(), live: new Map<string, Map<string, string>>(),
    expanded: new Set(prefs.expanded), position: prefs.anchor, taskId: target.taskId };
}

export function start(scope: ClientScope, csrf: string) {
  const client = connect(scope, csrf);
  const status = byId('compose-status');
  const notify = (text: string) => { status.textContent = text; status.title = text; };
  const storage = deviceState(scope, () => notify('本机存储不可用'));
  const prefs = (target: Target) => storage.get<ViewPrefs>(target.key) ?? { text: '', refs: [], expanded: [] };
  const first = storage.get<Target>('target:' + scope.viewId) ?? storage.get<Target>('last-target') ?? blank();
  let sequence = BigInt(storage.get<string>('sequence:' + scope.viewId) ?? '0') + 1n;
  let screen = screenFor(first, prefs(first));
  let focus: Focus = { scopeId: first.scopeId, focusSeq: String(sequence) };
  let painted = 0;
  let authorized = false;
  let hasBoard = false;
  let recheckViewer = false;
  let currentViewer = '';
  let reauthenticate = false;
  let commandDraft: { id: string; view: Screen; focusSeq: string; dialog: number } | undefined;
  let dialogSerial = 0;
  const back: Target[] = [];
  const sends = new Map((storage.get<Sending[]>(sentKey(scope)) ?? []).map(entry => [entry.inputId, entry]));
  const submittingDrafts = new Map<string, { inputId: string; revision: number; target: Target }>();
  const pageActions = new Map<string, { node: HTMLElement; signature: string }>();
  const edit = byId<HTMLTextAreaElement>('draft');
  const sendControl = byId<HTMLButtonElement>('send');
  const dialog = byId<HTMLDialogElement>('dialog');
  const dialogBody = byId('dialog-body');
  const scroll = byId('conversation-scroll');
  const railMedia = { events: matchMedia('(max-width: 760px)'), tasks: matchMedia('(max-width: 1200px)') };
  const rails = storage.get<{ events: boolean; tasks: boolean }>('rails') ?? { events: true, tasks: false };
  let drawer: 'events' | 'tasks' | undefined;
  let railFocus: HTMLElement | null = null;
  let resolving: string | undefined;
  let dialogError: HTMLElement | undefined;

  const collectionPool = new Map<string, { page: Pages; controller: AbortController; dirty: boolean }>();
  let eventFilter = '', taskFilter = 'recent', searchText = '';
  const collectionFilter = (shelf: Shelf) => shelf === 'events' ? eventFilter : shelf === 'tasks' ? taskFilter : searchText;

  function collection(shelf: Shelf) {
    const filter = collectionFilter(shelf);
    const key = shelf + ':' + filter;
    let entry = collectionPool.get(key);
    if (!entry) {
      entry = { page: new Pages({ key: shelf, args: shelf === 'chats' ? (filter ? { q: filter } : {}) :
        (filter && filter !== 'recent' ? { filter } : {}) },
        'items', id), controller: new AbortController(), dirty: false };
      collectionPool.set(key, entry);
    }
    return entry;
  }

  async function loadCollection(shelf: Shelf, more = false) {
    if (!authorized) return;
    const entry = collection(shelf);
    if (entry.page.loading) {
      if (!more) entry.dirty = true;
      return;
    }
    do {
      entry.dirty = false;
      await entry.page.load(client, entry.controller.signal, more, 'prefetch');
      more = false;
    } while (entry.dirty && !entry.controller.signal.aborted);
    schedule();
  }

  function seedBoard(snapshot: { value: HostWorkbench; streamEpoch: string; asOfSeq: string }) {
    const { value, streamEpoch } = snapshot;
    hasBoard = authorized = true;
    const list = [
      ['events:', value.eventItems], ['tasks:recent', value.taskItems], ['chats:', value.recentChats],
    ] as const;
    for (const [key, page] of list) {
      const shelf = key.slice(0, key.indexOf(':')) as Shelf;
      if (key !== shelf + ':' + collectionFilter(shelf)) continue;
      collection(shelf).page.seed({ streamEpoch, asOfSeq: page.asOfSeq, value: { items: page.items }, nextCursor: page.nextCursor });
    }
    for (const receipt of value.pendingInputs) receiptFor(receipt);
    for (const entry of sends.values()) {
      if (entry.boundScopeId || (entry.status === 'RECEIVED' && value.pendingInputs.some(input => input.inputId === entry.inputId))) continue;
      if (['REJECTED', 'NEEDS_REVIEW'].includes(entry.status)) continue;
      void client.query({ key: 'input', args: { id: entry.inputId } }, { priority: 'prefetch' })
        .then(result => {
          if (result.kind === 'ok') applyInput(entry.inputId, result.value.value);
        });
    }
    if (eventFilter && shelfVisible('events')) void loadCollection('events');
    if (taskFilter !== 'recent' && shelfVisible('tasks')) void loadCollection('tasks');
    if (dialog.open && searchText) void loadCollection('chats');
  }

  function remember() {
    screen.prefs.expanded = [...screen.expanded];
    storage.put(screen.target.key, screen.prefs);
  }

  function draftEdited() {
    screen.prefs.editRevision = (screen.prefs.editRevision ?? 0) + 1;
    remember();
    schedule();
  }

  function settleDraft(inputId: string, state: string) {
    for (const draft of submittingDrafts.values()) {
      if (draft.inputId !== inputId) continue;
      const key = draft.target.key;
      submittingDrafts.delete(key);
      if (state === 'REJECTED') {
        sends.delete(inputId);
        return;
      }
      const current = screen.target.key === key;
      const original = current ? screen.prefs : prefs(draft.target);
      if ((original.editRevision ?? 0) !== draft.revision) return;
      original.text = '';
      original.refs = [];
      original.editRevision = draft.revision + 1;
      if (current) edit.value = '';
      storage.put(key, original);
      return;
    }
  }

  function rememberTarget() {
    storage.put('sequence:' + scope.viewId, focus.focusSeq);
    storage.put('target:' + scope.viewId, screen.target);
    storage.put('last-target', screen.target);
  }

  function persistSends() {
    const entries = [...sends.values()];
    const finished = entries.filter(entry => entry.boundScopeId || entry.status === 'REJECTED');
    for (const entry of finished.slice(0, Math.max(0, finished.length - 24))) sends.delete(entry.inputId);
    storage.put(sentKey(scope), [...sends.values()]);
  }

  function receiptFor(receipt: InputReceipt) { applyInput(receipt.inputId, receipt); }

  function applyInput(inputId: string, value: Row) {
    const entry = sends.get(inputId);
    const state = str(value, 'status');
    if (!entry || !state || (entry.boundScopeId && state !== 'BOUND') ||
      (entry.status === 'NEEDS_TARGET' && state === 'RECEIVED')) return;
    const bound = str(value, 'boundScopeId');
    const linkState = str(value, 'linkState') ?? (value.targetIssue === 'TARGET_UNAVAILABLE' ? 'TARGET_UNAVAILABLE' : undefined);
    if (linkState) entry.linkState = linkState;
    if (state === 'BOUND' && bound) {
      const fresh = !entry.boundScopeId;
      entry.boundScopeId = bound;
      entry.boundWorkspaceId = str(value, 'boundWorkspaceId');
      entry.resolutionIssue = undefined;
      if (fresh && (!entry.boundWorkspaceId || entry.boundWorkspaceId === scope.workspaceId) &&
        entry.viewId === scope.viewId && entry.origin === screen.target.key && entry.focusSeq === focus.focusSeq &&
        !screen.target.scopeId && !edit.value && !screen.prefs.refs.length) navigate(forScope(bound));
    }
    entry.status = state;
    persistSends();
    schedule();
  }

  function screenPage(key: string, identity: string, more = false) {
    const view = screen;
    const cacheKey = key + ':' + identity;
    let page = view.reads.get(cacheKey);
    if (!page) {
      const field = ({ 'turn.chunks': 'chunkSeq', 'run.trace': 'seq', 'task.runs': 'runId' } as Record<string, string>)[key] ?? 'id';
      page = new Pages({ key, args: { id: identity, ...(key === 'input' && { include: 'content' }) } }, 'items',
        row => str(row, field) ?? '', key !== 'task.runs');
      view.reads.set(cacheKey, page);
      void loadScreen(view, page);
    }
    if (more) void loadScreen(view, page, true);
    return page;
  }

  async function loadScreen(view: Screen, page: Pages, more = false) {
    if (!authorized || view.stop.signal.aborted) return;
    if (page.loading) {
      if (!more) view.dirty.add(page);
      return;
    }
    do {
      view.dirty.delete(page);
      await page.load(client, view.stop.signal, more);
      more = false;
    } while (view.dirty.has(page) && !view.stop.signal.aborted);
    if (!view.stop.signal.aborted) schedule();
  }

  function makeTimeline() {
    return timeline({ expanded: screen.expanded, read: screenPage, show: showResource,
      save: () => { remember(); schedule(); },
      more: () => { if (screen.page) void loadScreen(screen, screen.page, true); },
      open: scopeId => navigate(forScope(scopeId)), resolve: inputId => openHistory(inputId),
    });
  }
  let stage = makeTimeline();

  const inspector = viewer(client, scope, (ref, title) => {
    if (!screen.prefs.refs.some(old => old.id === ref.id && old.versionId === ref.versionId)) {
      screen.prefs.refs.push({ ...ref, title });
      draftEdited();
    }
    edit.focus();
  });

  function showResource(item: Resource) {
    const tabs = screen.prefs.tabs ??= [];
    const key = resourceKey(item);
    const index = tabs.findIndex(tab => resourceKey(tab) === key);
    if (index < 0) tabs.push(item);
    else tabs[index] = item;
    screen.prefs.selected = item;
    remember();
    paintViewer(true);
  }

  function paintViewer(reveal = false) {
    let item = screen.prefs.selected;
    if (item?.kind === 'task' && screen.taskId === item.taskId) {
      const task = screen.reads.get('task.runs:' + item.taskId)?.value?.task;
      const version = str(task, 'version');
      if (version && item.version !== version) {
        const updated = { ...item, version };
        screen.prefs.tabs = screen.prefs.tabs?.map(tab => resourceKey(tab) === resourceKey(updated) ? updated : tab);
        item = screen.prefs.selected = updated;
        remember();
      }
    }
    const key = authorized && item && !drawer && screen.page?.error !== '权限已失效' ? JSON.stringify([focus, item]) : '';
    if (key === currentViewer && !recheckViewer && !reveal) return;
    currentViewer = key;
    recheckViewer = false;
    if (key && item) inspector.open(item, screen.prefs.tabs ?? [item], focus, showResource, reveal);
    else inspector.clear();
  }

  function navigate(next: Target, push = true) {
    if (screen.target.key === next.key) { closeDrawer(); return; }
    if (push) back.push(screen.target);
    screen.prefs.anchor = screen.position ?? anchor();
    remember();
    screen.stop.abort();
    stage.close();
    inspector.clear();
    currentViewer = '';
    screen = screenFor(next, prefs(next));
    sequence++;
    focus = { scopeId: next.scopeId, focusSeq: String(sequence) };
    rememberTarget();
    stage = makeTimeline();
    edit.value = screen.prefs.text;
    notify('');
    closeDrawer(false);
    bottom();
    client.setFocus(focus);
    schedule();
  }

  function selectRow(row: Row, shelf: Shelf) {
    const scopeId = str(row, 'scopeId');
    if (!scopeId) return;
    const targetId = id(row);
    navigate({ ...forScope(scopeId), title: str(row, 'title'),
      kind: shelf === 'events' ? 'event' : shelf === 'tasks' ? 'task' : 'chat',
      taskId: shelf === 'tasks' ? targetId : undefined, eventId: shelf === 'events' ? targetId : undefined });
    if (shelf === 'events' && row.readAt === null) command('event.read', targetId, {});
  }

  function command(type: string, targetId: string | undefined, args: unknown, expectedVersion?: string) {
    const request: Command = { commandId: crypto.randomUUID(), type, targetId, expectedVersion, args };
    void client.command(request);
    return request.commandId;
  }

  function paintRails() {
    for (const shelf of ['events', 'tasks'] as const) {
      const rail = byId(shelf + '-rail');
      const control = byId(shelf + '-toggle');
      const open = railMedia[shelf].matches ? drawer === shelf : rails[shelf];
      rail.hidden = !open;
      rail.inert = !!drawer && drawer !== shelf;
      control.setAttribute('aria-expanded', String(open));
    }
    byId('conversation').inert = !!drawer;
    const overlay = byId('overlay');
    overlay.hidden = !drawer;
    overlay.classList.toggle('visible', !!drawer);
  }

  function shelfVisible(shelf: Shelf) {
    if (shelf === 'chats') return dialog.open;
    return (dialog.open && !!resolving) || (railMedia[shelf].matches ? drawer === shelf : rails[shelf]);
  }

  function closeDrawer(restore = true) {
    if (!drawer) return;
    drawer = undefined;
    paintRails();
    if (restore && railFocus?.isConnected) railFocus.focus();
    railFocus = null;
    schedule();
  }

  function toggleShelf(shelf: 'events' | 'tasks') {
    if (railMedia[shelf].matches) {
      if (drawer === shelf) { closeDrawer(); return; }
      railFocus = document.activeElement as HTMLElement;
      drawer = shelf;
      paintRails();
      byId(shelf + '-rail').querySelector<HTMLButtonElement>('button')?.focus();
    } else {
      rails[shelf] = !rails[shelf];
      storage.put('rails', rails);
      paintRails();
    }
    const page = collection(shelf).page;
    if (hasBoard && (!page.value || collection(shelf).dirty) && !page.loading && shelfVisible(shelf)) void loadCollection(shelf);
    schedule();
  }

  function paintCollection(shelf: Shelf, target: HTMLElement) {
    const page = collection(shelf).page;
    const children: HTMLElement[] = [];
    const resolvingNow = shelf === 'chats' ? resolving : undefined;
    const entries = page.items.filter(row => shelf !== 'tasks' || row.origin === 'USER');
    if (resolvingNow) {
      for (const other of ['events', 'tasks'] as const) {
        entries.push(...collection(other).page.items.filter(row => other === 'events' || row.origin === 'USER'));
      }
    }
    for (const row of entries) {
      const scopeId = str(row, 'scopeId');
      if (!scopeId) continue;
      const select = () => {
        if (resolvingNow) {
          selectInputTarget(resolvingNow, { scopeId, ...(row.origin === 'USER' && { taskId: id(row) }) });
          dialog.close();
        } else {
          if (shelf === 'chats') dialog.close();
          selectRow(row, shelf);
        }
      };
      const key = shelf + ':' + id(row);
      const title = str(row, 'title') ?? shelfNames[shelf];
      const signature = JSON.stringify([title, row.status, row.readAt, row.version, resolvingNow]);
      let entry = pageActions.get(key);
      if (!entry || signature !== entry.signature) {
        const item = element(shelf === 'chats' ? 'div' : 'li');
        const control = button('', select, 'rail-item');
        const name = element('span', 'name');
        if (shelf === 'events' && row.readAt === null) {
          const mark = element('span', 'unread');
          mark.setAttribute('aria-label', '未读');
          name.append(mark);
        }
        name.append(title);
        const source = shelf === 'events' ? str(row, 'sourceId')?.slice(0, 8) : undefined;
        control.append(name, element('span', 'meta', [label(str(row, 'status')), source].filter(Boolean).join(' · ')));
        item.append(control);
        entry = { node: item, signature };
        pageActions.set(key, entry);
      }
      const control = entry.node.firstElementChild!;
      control.setAttribute('aria-current', String(screen.target.scopeId === scopeId));
      children.push(entry.node);
    }
    const error = page.error || page.olderError;
    if (!entries.length || error) children.push(element(shelf === 'chats' ? 'p' : 'li', 'empty-list',
      error || (!page.value && authorized ? '正在读取…' : '暂无' + shelfNames[shelf])));
    if (page.cursor) {
      const more = button('加载更多' + shelfNames[shelf], () => { void loadCollection(shelf, true); }, 'text-button');
      if (shelf === 'chats') children.push(more);
      else { const entry = element('li'); entry.append(more); children.push(entry); }
    }
    if (page.error) {
      const retry = button('重试', () => { void loadCollection(shelf); }, 'text-button');
      if (shelf === 'chats') children.push(retry);
      else { const entry = element('li'); entry.append(retry); children.push(entry); }
    }
    arrange(target, children);
  }

  function modal(title: string) {
    dialogSerial++;
    byId('dialog-title').textContent = title;
    dialogBody.replaceChildren();
    if (!dialog.open) dialog.showModal();
  }

  function selectInputTarget(inputId: string, args: { scopeId: string; taskId?: string; workspaceId?: string }) {
    const input = sends.get(inputId);
    if (input) {
      input.resolutionIssue = undefined;
      input.linkState = undefined;
    }
    command('input.resolve', inputId, args);
    schedule();
  }

  function openHistory(inputId?: string) {
    resolving = inputId;
    modal(inputId ? '选择消息归属' : '对话历史');
    const search = element('input', 'history-search');
    search.type = 'search';
    search.placeholder = '搜索普通会话';
    search.setAttribute('aria-label', '搜索普通会话');
    search.maxLength = 256;
    search.value = searchText;
    const list = element('div', 'dialog-list');
    list.id = 'history-list';
    let timer = 0;
    const serial = dialogSerial;
    search.oninput = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!dialog.open || dialogSerial !== serial) return;
        if (searchText !== search.value.trim()) {
          const key = 'chats:' + searchText;
          collectionPool.get(key)?.controller.abort();
          collectionPool.delete(key);
          searchText = search.value.trim();
        }
        void loadCollection('chats');
        schedule();
      }, 180);
    };
    dialogBody.append(search, list);
    if (inputId) {
      const cross = element('details', 'target-workspace');
      cross.append(element('summary', 'text-button', '使用其他工作空间的目标'));
      const form = element('form');
      const workspace = element('input');
      const target = element('input');
      for (const field of [workspace, target]) {
        field.required = true;
        field.pattern = uuid.source.slice(1, -1).replaceAll('a-f', 'a-fA-F');
        field.maxLength = 36;
      }
      const wsLabel = element('label', 'dialog-field', '工作空间 ID');
      const targetLabel = element('label', 'dialog-field', '目标范围 ID');
      wsLabel.append(workspace);
      targetLabel.append(target);
      const submit = element('button', 'button primary', '确认归属');
      submit.type = 'submit';
      form.append(wsLabel, targetLabel, submit);
      form.onsubmit = event => {
        event.preventDefault();
        const workspaceId = workspace.value, scopeId = target.value;
        if (!uuid.test(workspaceId) || !uuid.test(scopeId)) return;
        selectInputTarget(inputId, { workspaceId, scopeId });
        dialog.close();
      };
      cross.append(form);
      dialogBody.append(cross);
    }
    search.focus();
    if (!collection('chats').page.value || collection('chats').dirty) void loadCollection('chats');
    if (inputId) {
      for (const shelf of ['events', 'tasks'] as const) {
        if (!collection(shelf).page.value || collection(shelf).dirty) void loadCollection(shelf);
      }
    }
    schedule();
  }

  function newTask() {
    if (!authorized) return;
    closeDrawer(false);
    modal('新建任务');
    const form = element('form');
    const title = element('input');
    const objective = element('textarea');
    title.required = objective.required = true;
    title.maxLength = 256;
    objective.maxLength = 8192;
    objective.rows = 3;
    objective.value = edit.value;
    const fields = [element('label', 'dialog-field', '任务名称'), element('label', 'dialog-field', '交付目标')];
    fields[0].append(title);
    fields[1].append(objective);
    const submit = element('button', 'button primary', '创建任务');
    submit.type = 'submit';
    dialogError = element('p', 'status-help');
    dialogError.setAttribute('role', 'status');
    const actions = element('div', 'dialog-controls');
    actions.append(dialogError, submit);
    form.append(...fields, actions);
    const view = screen;
    const origin = focus.focusSeq;
    const serial = dialogSerial;
    form.onsubmit = event => {
      event.preventDefault();
      if (!title.value.trim() || !objective.value.trim() || submit.disabled) return;
      submit.disabled = true;
      dialogError!.textContent = '正在创建…';
      const eventId = str(view.page?.value?.scope, 'eventId') ?? view.target.eventId;
      const inputRefs = view.prefs.refs.map(({ title: _title, ...ref }) => ref);
      const requestId = command('task.create', undefined, {
        title: title.value.trim(), objective: objective.value.trim(), inputRefs, constraints: [],
        acceptance: { criteria: [], outputs: [], reviewRequired: false }, ...(eventId && { relatedEventId: eventId }),
      });
      commandDraft = { id: requestId, view, focusSeq: origin, dialog: serial };
    };
    dialogBody.append(form);
    title.focus();
  }

  function paint() {
    painted = 0;
    const fromHost = screen.page?.value?.scope;
    const title = str(fromHost, 'title') ?? screen.target.title ?? (screen.target.scopeId ? '当前对话' : '新对话');
    const kind = str(fromHost, 'kind') ?? screen.target.kind;
    screen.taskId = str(fromHost, 'taskId') ?? screen.target.taskId;
    byId('scope-title').textContent = title;
    byId('scope-kind').textContent = kind ? kinds[kind] ?? kind : screen.target.scopeId ? '正在读取归属' : '本机草稿';
    byId('compose-target').textContent = title;
    byId<HTMLButtonElement>('back').disabled = !back.length;
    byId<HTMLButtonElement>('new-task').disabled = !authorized;
    const task = screen.taskId && authorized ? screenPage('task.runs', screen.taskId) : undefined;
    const taskRow = task?.value?.task;
    const currentRunId = str(taskRow, 'currentRunId');
    const run = task?.items.find(row => row.runId === currentRunId);
    const currentStatus = str(taskRow, 'status') ?? '';
    const taskVersion = str(taskRow, 'version');
    const controls = byId('task-controls');
    const items: HTMLElement[] = [];
    const ending = ['COMPLETED', 'FAILED', 'CANCELLED'].includes(currentStatus);
    if (screen.taskId && taskVersion) {
      const taskId = screen.taskId;
      const more = element('details', 'task-actions');
      more.append(element('summary', 'button', '任务操作'));
      const list = element('div');
      const mode = str(run, 'mode');
      if (currentRunId && !ending && (mode === 'ACTIVE' || mode === 'PAUSED')) {
        const action = mode === 'PAUSED' ? 'resume' : 'pause';
        list.append(button(mode === 'PAUSED' ? '恢复任务' : '暂停任务', () => command('task.' + action, taskId, { runId: currentRunId }, taskVersion)));
        list.append(button('取消任务', () => command('task.cancel', taskId, { runId: currentRunId }, taskVersion)));
      }
      if (taskRow?.origin === 'USER' && (ending || taskRow.archivedAt)) {
        list.append(button(taskRow.archivedAt ? '移出归档' : '归档任务',
          () => command(taskRow.archivedAt ? 'task.unarchive' : 'task.archive', taskId, {}, taskVersion)));
      }
      list.append(button('任务详情', () => showResource({ kind: 'task', taskId, version: taskVersion, title: '任务详情' })));
      more.append(list);
      const signature = JSON.stringify([taskId, taskVersion, currentRunId, currentStatus, mode]);
      const existing = controls.querySelector<HTMLElement>('.task-actions');
      more.dataset.signature = signature;
      items.unshift(existing?.dataset.signature === signature ? existing : more);
    }
    arrange(controls, items);
    const pending = [...sends.values()].filter(entry => entry.origin === screen.target.key).map(entry =>
      entry.boundWorkspaceId && entry.boundWorkspaceId !== scope.workspaceId
        ? { ...entry, boundScopeId: undefined, linkedElsewhere: true } : entry);
    if (stage.render(screen.page, task, pending, screen.live, screen.position,
      kind === 'event' ? '在此继续讨论原事件。' : kind === 'task' ? '在此继续讨论当前任务。' : undefined)) screen.position = undefined;
    else if (screen.position && screen.page?.cursor && !screen.page.loading && !screen.page.error && !screen.page.olderError) {
      void loadScreen(screen, screen.page, true);
    }
    else if (screen.page?.value && !screen.page.cursor) screen.position = undefined;
    const active = stage.activeTurn();
    const stop = byId<HTMLButtonElement>('stop');
    stop.hidden = !active || !authorized;
    stop.onclick = active ? () => { command('turn.stop', active, {}); } : null;
    sendControl.disabled = !authorized || !edit.value.trim() || submittingDrafts.has(screen.target.key) || (!!screen.page && !screen.page.value) ||
      (!!screen.taskId && !taskVersion);
    byId('composer').dataset.phase = active ? 'thinking' : '';
    const references = byId('compose-reference');
    const signature = JSON.stringify(screen.prefs.refs);
    if (references.dataset.signature !== signature) {
      references.dataset.signature = signature;
      references.replaceChildren(...screen.prefs.refs.map(ref => {
        const chip = button(ref.title + (ref.versionId ? ' · ' + ref.versionId.slice(0, 8) : '') + ' ×', () => {
          screen.prefs.refs = screen.prefs.refs.filter(old => old !== ref);
          draftEdited(); edit.focus();
        }, 'reference-chip');
        chip.title = '移除引用 · ' + (ref.versionId ?? ref.id);
        return chip;
      }));
    }
    paintRails();
    paintCollection('events', byId('event-list'));
    paintCollection('tasks', byId('task-list'));
    const history = document.getElementById('history-list');
    if (dialog.open && history) paintCollection('chats', history);
    const displayed = new Set([...document.querySelectorAll('.rail-item')].map(node => node.parentElement));
    for (const [key, entry] of pageActions) if (!displayed.has(entry.node)) pageActions.delete(key);
    paintViewer();
  }

  function schedule() { if (!painted) painted = requestAnimationFrame(paint); }

  function clearData() {
    authorized = hasBoard = false;
    for (const collection of collectionPool.values()) collection.controller.abort();
    collectionPool.clear();
    pageActions.clear();
    screen.prefs.anchor = screen.position ?? readingAnchor();
    screen.stop.abort();
    stage.close();
    screen = screenFor(screen.target, screen.prefs);
    stage = makeTimeline();
    currentViewer = '';
    inspector.clear();
    schedule();
  }

  client.subscribe(notice => {
    switch (notice.kind) {
      case 'connection': {
        const descriptions = { IDLE: '已关闭', RESTORING: '正在读取工作区', CATCHING_UP: '正在同步',
          LIVE: '已连接', BACKOFF: '正在重连', PAUSED: '连接暂停' };
        const connection = byId('connection');
        connection.lastElementChild!.textContent = descriptions[notice.state];
        connection.firstElementChild!.classList.toggle('offline', notice.state !== 'LIVE');
        if (notice.state === 'PAUSED') clearData();
        break;
      }
      case 'workbench': reauthenticate = false; seedBoard(notice.snapshot); break;
      case 'query':
        if (notice.focus.focusSeq !== focus.focusSeq || notice.focus.scopeId !== focus.scopeId || !screen.page) break;
        if (notice.result.kind === 'ok') {
          const oldPosition = screen.position ?? readingAnchor();
          if (screen.page.seed(notice.result.value)) screen.position = oldPosition;
        }
        else screen.page.error = reason(notice.result);
        break;
      case 'invalidated':
        if (!notice.objectKey && ['RESET_REQUIRED', 'CHANGE_TOO_LARGE', 'RESTORE', 'AUTHORIZATION_CHANGED',
          'CHANGE_OVERFLOW', 'CHANGE_UNAVAILABLE', 'FORBIDDEN', 'UNAUTHENTICATED'].includes(notice.code)) clearData();
        if (notice.objectKey && notice.code === 'FORBIDDEN') {
          if (screen.target.scopeId === notice.objectKey) {
            screen.page?.revoke();
            inspector.clear();
            currentViewer = '';
          }
          else for (const page of screen.reads.values()) if (page.query.args.id === notice.objectKey) page.revoke();
        }
        break;
      case 'sync-error':
        reauthenticate = ['UNAUTHENTICATED', 'FORBIDDEN', 'AUTHORIZATION_CHANGED'].includes(notice.code);
        notify(reason({ kind: 'rejected', code: notice.code }));
        break;
      case 'submission': {
        const { request, receipt, state, code } = notice;
        if (request.kind === 'input') {
          let entry = sends.get(request.input.inputId);
          settleDraft(request.input.inputId, state);
          if (!entry) {
            const origin = request.focus.scopeId ? forScope(request.focus.scopeId).key : 'draft:recovered:' + request.input.inputId;
            entry = { inputId: request.input.inputId, text: request.input.text, refs: request.input.refs,
              origin, focusSeq: request.focus.focusSeq, viewId: request.scope.viewId, status: state };
            sends.set(entry.inputId, entry);
          }
          if (receipt && 'inputId' in receipt) receiptFor(receipt);
          else if (!entry.boundScopeId && !['NEEDS_TARGET', 'RECEIVED'].includes(entry.status)) entry.status = state;
          persistSends();
          if (code && entry.origin === screen.target.key) notify(reason({ kind: 'rejected', code }));
        } else {
          const resolution = request.command.type === 'input.resolve' ? request.command.targetId : undefined;
          if (resolution) {
            if (['CONFIRMED', 'REJECTED', 'NEEDS_REVIEW'].includes(state)) {
              const input = sends.get(resolution);
              if (input && state !== 'CONFIRMED') input.resolutionIssue = code ? reason({ kind: 'rejected', code }) : label(state);
              if (input?.status === 'NEEDS_TARGET' && input.linkState !== 'TARGET_UNAVAILABLE' &&
                receipt && 'commandId' in receipt && receipt.status === 'ACCEPTED') {
                input.linkState = 'PENDING';
              }
              persistSends();
            }
            break;
          }
          const draft = commandDraft;
          if (draft?.id === request.command.commandId && (state === 'CONFIRMED' || state === 'REJECTED' || state === 'NEEDS_REVIEW')) {
            commandDraft = undefined;
            if (state === 'CONFIRMED' && receipt && 'commandId' in receipt && receipt.targetId) {
              const id = receipt.targetId;
              void client.query({ key: 'task.runs', args: { id } }, { priority: 'prefetch', signal: draft.view.stop.signal }).then(result => {
                if (screen !== draft.view || focus.focusSeq !== draft.focusSeq || dialogSerial !== draft.dialog || !dialog.open) return;
                const home = result.kind === 'ok' ? str(result.value.value.task, 'homeScopeId') : undefined;
                if (!home) { if (dialogError) dialogError.textContent = '任务已创建，请从任务栏打开'; return; }
                dialog.close();
                navigate({ ...forScope(home), kind: 'task', taskId: id });
              });
            } else if (dialogSerial === draft.dialog && dialogError) {
              dialogError.textContent = label(state) + (code ? ' · ' + reason({ kind: 'rejected', code }) : '');
              const submit = dialogBody.querySelector<HTMLButtonElement>('button[type="submit"]');
              if (submit && state === 'REJECTED') submit.disabled = false;
            }
          } else if (code) notify(reason({ kind: 'rejected', code }));
        }
        break;
      }
      case 'changes': {
        const refresh = new Set<Shelf>();
        const affected = new Set<string>();
        const view = screen;
        for (const change of notice.items) {
          if (change.kind === 'input.changed') applyInput(change.objectId, change.data);
          if (change.kind === 'event.changed') refresh.add('events');
          if (change.kind === 'task.changed') refresh.add('tasks');
          if (change.kind === 'conversation.changed') refresh.add('chats');
          if (change.kind === 'timeline.added') {
            refresh.add('events'); refresh.add('tasks'); refresh.add('chats');
          }
          if (change.kind === 'turn.chunk' && view === screen && change.scopeId === focus.scopeId) {
            const seq = str(change.data, 'chunkSeq'), text = str(change.data, 'text');
            const chunks = view.live.get(change.objectId) ?? new Map<string, string>();
            if (seq && text !== undefined) {
              chunks.set(seq, text);
              while (chunks.size > 64) chunks.delete(chunks.keys().next().value!);
              view.live.set(change.objectId, chunks);
            }
          }
          if (change.kind !== 'workspace.view.changed' && change.kind !== 'turn.chunk') affected.add(change.objectId);
          if ((change.kind === 'access.changed' || change.kind === 'ui.contribution.changed') ||
            (change.version && screen.prefs.selected?.kind === 'task' && screen.prefs.selected.taskId === change.objectId)) {
            inspector.clear();
            currentViewer = '';
            recheckViewer = true;
          }
        }
        for (const shelf of refresh) {
          for (const [key, entry] of collectionPool) if (key.startsWith(shelf + ':')) entry.dirty = true;
          if (shelfVisible(shelf)) void loadCollection(shelf);
        }
        if (screen === view) for (const page of screen.reads.values()) {
          const objectId = String(page.query.args.id);
          const affectedBy = notice.items.some(change => change.objectId === objectId || change.data.runId === objectId ||
            (page.query.key === 'task.runs' && change.scopeId === focus.scopeId && change.kind === 'run.changed') ||
            (page.query.key === 'run.trace' && change.data.currentRunId === objectId));
          if (affectedBy) void loadScreen(screen, page);
        }
        const shown = screen.prefs.selected;
        if (shown?.kind === 'turn' && notice.items.some(change => change.objectId === shown.turnId) ||
          shown?.kind === 'run' && affected.has(shown.runId)) inspector.refresh();
        break;
      }
    }
    schedule();
  });

  byId('connection').onclick = () => {
    notify('');
    if (reauthenticate) void client.open(scope, focus);
    else void client.restore();
  };
  byId('new-chat').onclick = () => { navigate(blank()); edit.focus(); };
  byId('back').onclick = () => { const previous = back.pop(); if (previous) navigate(previous, false); };
  byId('events-toggle').onclick = () => toggleShelf('events');
  byId('tasks-toggle').onclick = () => toggleShelf('tasks');
  for (const shelf of ['events', 'tasks'] as const) railMedia[shelf].addEventListener('change', () => {
    closeDrawer();
    if (shelfVisible(shelf) && collection(shelf).dirty) void loadCollection(shelf);
    schedule();
  });
  byId('overlay').onclick = () => closeDrawer();
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && drawer) closeDrawer(); });
  byId('history').onclick = () => openHistory();
  byId('new-task').onclick = newTask;
  byId('close-dialog').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    resolving = undefined; dialogBody.replaceChildren();
  });
  byId('close-inspector').onclick = () => {
    screen.prefs.selected = undefined;
    remember();
    paintViewer();
  };
  byId('latest').onclick = bottom;
  scroll.addEventListener('scroll', () => {
    byId('latest').hidden = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 70;
    if (!screen.position) screen.prefs.anchor = anchor();
  }, { passive: true });
  for (const shelf of ['events', 'tasks'] as const) {
    for (const control of byId(shelf === 'events' ? 'event-filters' : 'task-filters').querySelectorAll('button')) {
      control.onclick = () => {
        const next = control.dataset.filter!;
        if (shelf === 'events') eventFilter = next;
        else taskFilter = next;
        for (const peer of control.parentElement!.querySelectorAll('button')) peer.setAttribute('aria-pressed', String(peer === control));
        void loadCollection(shelf);
        schedule();
      };
    }
  }
  edit.value = screen.prefs.text;
  edit.oninput = () => { screen.prefs.text = edit.value; draftEdited(); };
  edit.onkeydown = event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      byId<HTMLFormElement>('composer').requestSubmit();
    }
  };
  byId<HTMLFormElement>('composer').onsubmit = event => {
    event.preventDefault();
    const text = edit.value.trim();
    if (!authorized || !text || drawer || submittingDrafts.has(screen.target.key) || (screen.page && !screen.page.value)) return;
    const { taskId } = screen;
    const version = taskId ? str(screen.reads.get('task.runs:' + taskId)?.value?.task, 'version') : undefined;
    if (taskId && !version) return;
    const inputId = crypto.randomUUID();
    const refs = screen.prefs.refs.map(({ title: _title, ...ref }) => ref);
    sends.set(inputId, { inputId, origin: screen.target.key, viewId: scope.viewId,
      focusSeq: focus.focusSeq, text, refs, status: 'SENDING' });
    submittingDrafts.set(screen.target.key, { inputId, target: screen.target, revision: screen.prefs.editRevision ?? 0 });
    persistSends();
    notify('');
    schedule();
    void client.send({ inputId, text, refs, ...(focus.scopeId && {
      target: { scopeId: focus.scopeId, ...(taskId && { taskId, expectedVersion: version }) },
    }) });
  };
  window.addEventListener('pagehide', () => {
    screen.prefs.anchor = screen.position ?? anchor();
    remember();
    client.close();
    clearData();
    submittingDrafts.clear();
  });
  window.addEventListener('pageshow', event => { if (event.persisted) void client.open(scope, focus); });
  rememberTarget();
  schedule();
  void client.open(scope, focus);
}
