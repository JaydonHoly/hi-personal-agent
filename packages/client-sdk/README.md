# Personal Agent Client SDK

`@personal-agent/client-sdk` runs with the Fetch, Streams, AbortSignal and Web Crypto APIs. It has no runtime dependencies. Inject a `ClientPort` or use the Personal Agent HTTP/SSE adapter.

```ts
import { createClient } from '@personal-agent/client-sdk';
import { createHttpTransport } from '@personal-agent/client-sdk/http';

const client = createClient({
  transport: createHttpTransport({
    baseUrl: location.origin,
    headers: () => ({ 'X-CSRF-Token': csrfToken }),
  }),
  pendingStore,
});

const unsubscribe = client.subscribe(notice => render(notice));
await client.open({ principalKey, authorizationGeneration, workspaceId, viewId },
  { scopeId: null, focusSeq: '0' });
await client.send({ inputId: crypto.randomUUID(), text: 'Summarize this task', refs: [] });

// When the application releases this view:
unsubscribe();
client.close();
```

The application supplies authentication, focus, drafts, rendering and stable IDs for user actions. Treat snapshots and notices as read-only. Apply change notices in order. On invalidation, release the affected projection. Use the workbench and focused-query notices to populate the restored view. A paused authorization requires opening with a trusted scope. `restore()` retries recoverable transport or storage failures using the original pending identities. A request marked `NEEDS_REVIEW` stays in the store with its original epoch.

A `PendingStore` atomically upserts and removes by principal, workspace, request kind and request ID. Its `load` returns the workspace's pending records for that principal, including records from other views. The SDK keeps each request's original view, authorization generation, payload and sending anchor. The default store lasts for the lifetime of the client.

The HTTP adapter registers `events`, `tasks`, `chats`, `scope`, `turn.chunks`, `task.runs`, `run.trace`, `input`, `artifact.version` and `capabilities`. Object queries take `args.id`. `artifact.version` accepts `args.versionId`. Pass `nextCursor` unchanged to the next query. Use `mergePageItems` with the record or chunk identity to join overlapping pages. `download` streams an authorized artifact to a `WritableStream` using one shared read slot. Use `stats()` to inspect logical byte budgets and queue peaks.

For a UI contribution, provide a `UiPort` that resolves Host-authorized descriptors and a `Renderer` that returns a disposer. The bridge binds authorized object queries to the granted object. Renderers pass an empty `args` object and may pass pagination fields. The SDK binds supported commands to the object and version. An application can register additional scoped command binders through `mountCommands`. The binder must validate command parameters and preserve the object's authorization boundary. Use the application's basic view when mounting returns `fallback`. An isolated renderer is responsible for its execution environment and for exposing only the granted bridge operations.
