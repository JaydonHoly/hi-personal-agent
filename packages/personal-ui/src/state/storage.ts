import type { ClientScope, Pending, PendingStore } from '@personal-agent/client-sdk';

const namespace = (scope: ClientScope) => 'personal-agent.ui:' + JSON.stringify([scope.principalKey, scope.workspaceId]);
const pendingPrefix = (scope: ClientScope) => namespace(scope) + ':outbox:';
const pendingKey = (entry: Pending) => pendingPrefix(entry.scope) + (entry.kind === 'input'
  ? 'input:' + entry.input.inputId : 'command:' + entry.command.commandId);

export const pendingStore: PendingStore = {
  async load(scope) {
    const entries: Pending[] = [];
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(pendingPrefix(scope))) continue;
      const entry = read<Pending>(localStorage, key);
      if (entry) entries.push(entry);
    }
    return entries;
  },
  async put(request) { localStorage.setItem(pendingKey(request), JSON.stringify(request)); },
  async remove(request) { localStorage.removeItem(pendingKey(request)); },
};

export function read<T>(storage: Storage, key: string): T | undefined {
  const value = storage.getItem(key);
  if (value === null) return;
  try { return JSON.parse(value) as T; } catch { return; }
}

export function deviceState(scope: ClientScope, issue: () => void) {
  const prefix = namespace(scope) + ':view:';
  const memory = new Map<string, string>();
  return {
    get<T>(name: string): T | undefined {
      const value = memory.get(name);
      if (value !== undefined) return JSON.parse(value) as T;
      try { return read<T>(localStorage, prefix + name); } catch { issue(); }
    },
    put(name: string, value: unknown) {
      const encoded = JSON.stringify(value);
      memory.set(name, encoded);
      try { localStorage.setItem(prefix + name, encoded); } catch { issue(); }
    },
  };
}
