# Personal Agent Extension SDK

The ESM package targets Node.js 22.16 through 24. Export an extension from its declared backend entrypoint.

```ts
import { defineExtension } from '@personal-agent/extension-sdk';

export default defineExtension({
  provides: [{ capability: 'gateway.delivery', major: 1, schema: 'gateway.delivery@1' }],
  async start({ host, signal }) {
    // Inject these functions into createGateway alongside the channel adapter's send implementation.
    const { admit, authorizeDispatch } = host.gateway;
    await runChannel({ admit, authorizeDispatch, host, signal });
  },
});
```

`provides` must match the manifest during the handshake. The host owns the write transaction, retry identity and connection identity. Use `host.gateway.checkpoint` and `host.gateway.advanceCheckpoint` for polled channels. Advance only across a prefix with confirmed intake or explicit disposition. For a new stream use expected version `"0"`. For a lost response re-read the checkpoint or replay the same command.

Use `host.work.claim` and the matching attempt to request dispatch. A `RECONCILE` claim carries the existing operation and the frozen delivery target for read-only evidence collection. Call `host.gateway.reportDelivery` with the original operation identity, dispatch generation, a stable receipt key and the observed evidence. Give a fresh read-only query its own receipt key and attach the active reconciliation attempt and lease as `reconciliation`. Keep the original platform reference in the evidence. `replyResourceScope` encodes an exact conversation and thread for grants. Each request takes an optional abort signal. Cancellation ends the SDK's wait and the host may already have committed the command.

The caller supplies a transport when using `createHostClient` outside the managed extension process. Port types live in `@personal-agent/protocol`. The separately publishable gateway SDK accepts its own equivalent port types and does not depend on these packages.

On hosts that supply `context.execution`, call `context.execution()` to use the Execution SDK over the existing work port. Pass a claimed `PLAN` to `context.execution(claim)` to submit that run's plan. A run query requires separately authorized read access.

An approved adapter with the `credential.use` permission can call `host.credentials.read({ connectorId, credentialRef, attempt })` during assigned work. Channel receivers and active MCP providers with `connector.connect` may establish their own registered connection without a work attempt. Keep the returned API key in adapter memory and pass it directly to the provider. Business requests and evidence use the configuration reference.

## Create and install an extension

```sh
npm install @personal-agent/extension-sdk@^1.1.0
npm exec -- personal-agent-extension init ./my-extension example.my-extension
npm exec -- personal-agent-extension validate ./my-extension
```

The template contains a runnable entry, Manifest and README. Use `description` for the summary shown in extension search. Put setup, permissions and usage in `README.md`. The CLI checks the same Manifest and entry files the host checks. Install the package's production dependencies in regular files or bundle the executable before staging. The host administrator approves the staged directory by digest, installs it, and enables it for a workspace. From the host checkout, run `pnpm start package-digest <directory>` to calculate the digest.

The host calls `prepare(signal)` during startup, activates the agreed routes, and calls `start({host, signal, unavailableOptional})`. Stop accepting work when the signal aborts. Implement `stop()` for cleanup that must finish within the host drain deadline. The handshake confirms the process can use the host protocol. Check the result of each work claim and report the health of external connections separately.

## Contribute existing resources

```json
{
  "contributes": {
    "mcpConnections": ["7ca88cb3-df4f-40ab-9f55-9383a1539865"],
    "skills": [{ "id": "ind-bridge", "version": "0.3.1" }],
    "contextBindings": ["scope.history"],
    "ui": [{
      "id": "task-summary",
      "slot": "task.detail",
      "grantConnectorId": "7ca88cb3-df4f-40ab-9f55-9383a1539865"
    }]
  }
}
```

Use `runtime: "declarative"` for resource-only packages. Include only the contributions you need. Resolve MCP connections and Skills in the workspace catalog. For a packaged Skill, add its relative `entry` ending in `SKILL.md`. Use the release version supplied by the Skill publisher. A UI contribution requests the `ui.mount` permission and declares its package-local HTML as `entrypoints.browser`. The host checks the object version and the workspace grant for `ui.mount:<extensionId>` before returning an isolated mount.

An Agent adapter with `context.read` can ask for its current context by passing the effective reply or plan attempt to `host.context.read`. Supply an optional `extensionId` to read one extension's contributions, and pass `skill: {id, version}` to load one Skill. An MCP adapter with `connector.connect` uses `host.connections.list()` to read its assigned settings and credential references. Follow `nextAfter` to read additional connections. Use `host.connections.report` with the connector ID, configuration version and observed connection status. Include the actual tool actions and input schemas with healthy reports and refresh them within five seconds.

Execute tools through `host.work` using the granted attempt. If a connection outage releases the attempt before dispatch, claim the work again after it recovers and use the same prepared operation ID. Retry an uncertain authorization response with its original command ID or reconcile the operation. Declare `sdkRange: "^1.1.0"` when using the context or connection ports.

## Verify the packaged SDK

Pack `@personal-agent/protocol`, `@personal-agent/execution-sdk` and `@personal-agent/extension-sdk` with `pnpm pack` from their workspace packages. Install the tarballs into an independent Node project. Copy the [consumer fixture](../../test/fixtures/extension-sdk-consumer.mts) into that project and compile it with TypeScript using NodeNext module resolution. Run the emitted JavaScript to exercise an injected transport. Use the installed `personal-agent-extension` binary to generate and validate a package in that project.
