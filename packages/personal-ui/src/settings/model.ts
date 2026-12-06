import { bootstrap } from '../state/client.js';
import { byId } from '../shell/dom.js';

type Model = { baseURL: string; name: string; hasApiKey: boolean; managedExternally: boolean; restartRequired: boolean; revision: string };

const unlock = byId<HTMLFormElement>('model-unlock');
const form = byId<HTMLFormElement>('model-settings');
const tokenField = byId<HTMLInputElement>('management-token');
const address = byId<HTMLInputElement>('model-base');
const nameField = byId<HTMLInputElement>('model-name');
const keyField = byId<HTMLInputElement>('model-secret');
const read = byId<HTMLButtonElement>('model-read');
const save = byId<HTMLButtonElement>('model-save');
const reload = byId<HTMLButtonElement>('model-reload');
const status = byId('model-status');
const context = (() => { try { return bootstrap(); } catch { return undefined; } })();
let token = '';
let model: Model | undefined;
let request: AbortController | undefined;

function show(saved: Model, written = false) {
  model = saved;
  address.value = saved.baseURL;
  nameField.value = saved.name;
  keyField.value = '';
  keyField.required = !saved.hasApiKey;
  byId('secret-info').textContent = saved.hasApiKey ? '已配置。留空保留现有密钥。修改 API 地址的来源时需输入新密钥。' : '首次配置需要 API Key。';
  unlock.hidden = true;
  form.hidden = false;
  for (const field of [address, nameField, keyField, save]) field.disabled = saved.managedExternally;
  status.textContent = saved.managedExternally ? '当前工作空间的模型由外部扩展管理。' : saved.restartRequired
    ? '已保存。重启 Host 后生效。' : written ? '已保存。' : saved.baseURL ? '已读取当前设置。' : '当前工作空间尚未配置模型。';
}

async function configure(method: 'GET' | 'PUT') {
  if (!context || request) return;
  const current = request = new AbortController();
  read.disabled = save.disabled = reload.disabled = true;
  status.textContent = method === 'GET' ? '正在读取设置…' : '正在保存设置…';
  try {
    const headers = new Headers({ authorization: 'Bearer ' + token });
    const writing = method === 'PUT';
    if (writing) headers.set('content-type', 'application/json');
    const payload = writing ? JSON.stringify({ baseURL: address.value.trim(), name: nameField.value.trim(),
      ...(keyField.value && { apiKey: keyField.value }), expectedRevision: model?.revision }) : undefined;
    const response = await fetch('/runtime/v1/workspaces/' + encodeURIComponent(context.scope.workspaceId) + '/config/model', {
      method, headers, body: payload, credentials: 'omit', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.any([current.signal, AbortSignal.timeout(12_000)]),
    });
    const data = await response.json();
    if (current.signal.aborted) return;
    if (response.status === 401) {
      token = '';
      tokenField.value = keyField.value = '';
      unlock.hidden = false;
      form.hidden = true;
      status.textContent = '管理令牌无效或已失效。';
      tokenField.focus();
    } else if (!response.ok) {
      status.textContent = response.status === 409 ? '配置已变更或由其他提供方管理。请重新读取。' :
        data.error?.message ?? 'Host 暂时无法处理配置请求。';
    } else show(data as Model, writing);
  } catch {
    if (!current.signal.aborted) status.textContent = '无法连接 Host。请检查连接后重试。';
  } finally {
    if (request === current) {
      request = undefined;
      read.disabled = reload.disabled = false;
      save.disabled = model?.managedExternally ?? true;
    }
  }
}

if (context) {
  read.disabled = false;
  unlock.onsubmit = event => {
    event.preventDefault();
    token = tokenField.value.trim();
    tokenField.value = '';
    void configure('GET');
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (model && !model.managedExternally) void configure('PUT');
  };
  reload.onclick = () => { void configure('GET'); };
  window.addEventListener('pagehide', () => {
    request?.abort();
    request = undefined;
    token = tokenField.value = keyField.value = '';
    model = undefined;
    unlock.hidden = false;
    form.hidden = true;
    read.disabled = false;
    status.textContent = '';
  });
} else status.textContent = '需要已认证的工作空间启动上下文。';
