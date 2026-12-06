import { bootstrap } from './state/client.js';
import { start } from './shell/workbench.js';
import { byId } from './shell/dom.js';

const context = (() => { try { return bootstrap(); } catch { return undefined; } })();
if (context) start(context.scope, context.csrf);
else {
  byId('connection').lastElementChild!.textContent = '需要认证';
  byId('compose-status').textContent = '等待工作区会话';
  byId('scope-kind').textContent = '当前没有已认证的启动上下文';
  for (const control of document.querySelectorAll<HTMLButtonElement>('button')) control.disabled = true;
}
