import type { MountScope, Renderer, UiPort } from '@personal-agent/client-sdk';
import { object, rows, str } from '../state/client.js';
import { element } from '../shell/dom.js';

export function apiRoot(workspaceId: string) { return '/api/v1/workspaces/' + encodeURIComponent(workspaceId); }

export function contribution(workspaceId: string, target: HTMLElement, expired: () => void) {
  const endpoint = apiRoot(workspaceId) + '/ui-contributions';
  let deadline = 0;
  let revision = '';
  const port: UiPort = {
    async resolve(scope: MountScope, signal) {
      const selection = { slot: scope.slot, objectId: scope.object.id, version: scope.objectVersion ?? '' };
      const response = await fetch(endpoint + '?' + new URLSearchParams(selection), {
        signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]), redirect: 'error', cache: 'no-store',
      });
      if (!response.ok) return { kind: 'rejected', code: 'CONTRIBUTION_UNAVAILABLE' };
      for (const item of rows(object(await response.json())?.items)) {
        if (Object.entries(selection).some(([key, value]) => item[key] !== value)) continue;
        const id = str(item, 'contributionId');
        const extensionId = str(item, 'extensionId');
        const generation = str(item, 'generation');
        const source = str(item, 'src');
        const expiry = Date.parse(str(item, 'expiresAt') ?? '');
        if (!id || !extensionId || !generation || !source || !(expiry > Date.now())) continue;
        const url = new URL(source, location.origin);
        const binding = { ...selection, extensionId, contributionId: id, generation };
        if (url.origin !== location.origin || url.pathname !== endpoint + '/content' ||
          url.username || url.password || url.hash ||
          url.searchParams.size !== Object.keys(binding).length ||
          Object.entries(binding).some(([key, value]) => url.searchParams.get(key) !== value)) continue;
        const preflight = await fetch(url, { redirect: 'error', cache: 'no-store',
          signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]) });
        void preflight.body?.cancel().catch(() => {});
        if (!preflight.ok || !preflight.headers.get('content-type')?.startsWith('text/html') ||
          !preflight.headers.get('content-security-policy')?.startsWith('sandbox;')) continue;
        deadline = expiry;
        revision = generation;
        return { kind: 'ok', value: [{ id: extensionId + '/' + id, revision, slot: scope.slot,
          mode: 'isolated', contentRef: url.href, queries: [], commands: [] }] };
      }
      return { kind: 'ok', value: [] };
    },
  };
  const renderer: Renderer = {
    async mount(item, _bridge, signal) {
      signal.throwIfAborted();
      if (item.revision !== revision || deadline <= Date.now()) throw new Error('Expired contribution');
      const frame = element('iframe', 'plugin-frame');
      frame.title = '授权插件 ' + item.id;
      frame.setAttribute('sandbox', '');
      frame.referrerPolicy = 'no-referrer';
      frame.src = item.contentRef;
      target.replaceChildren(frame);
      target.hidden = false;
      // Host normally grants a short lease. Recheck the real deadline when the tab wakes.
      let timer: number;
      const check = () => {
        window.clearTimeout(timer);
        const remaining = deadline - Date.now();
        if (remaining <= 0) { dispose(); expired(); }
        else timer = window.setTimeout(check, Math.min(remaining, 2_147_483_647));
      };
      const dispose = () => {
        window.clearTimeout(timer);
        document.removeEventListener('visibilitychange', check);
        if (frame.parentElement === target) {
          frame.remove();
          target.hidden = true;
        }
      };
      document.addEventListener('visibilitychange', check);
      check();
      return dispose;
    },
  };
  return { port, renderer };
}
