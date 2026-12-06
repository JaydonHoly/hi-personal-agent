# Personal Agent Execution SDK

`@personal-agent/execution-sdk` is an ESM package with TypeScript declarations and zero runtime dependencies. Use Node.js 22.16 through 24. Build a local archive with `pnpm --filter @personal-agent/execution-sdk pack`. Install the archive from the caller project with `npm install /path/to/personal-agent-execution-sdk-0.1.0.tgz`.

```ts
import { createExecution, validatePlan } from '@personal-agent/execution-sdk';
import type { ExecutionPlan, ExecutionPort } from '@personal-agent/execution-sdk';

export async function submit(
  port: ExecutionPort<unknown>, plan: ExecutionPlan, outputs: ReadonlySet<string>, commandId: string,
) {
  const validation = validatePlan(plan, outputs);
  if (!validation.valid) return validation;
  return createExecution(port).submit({ commandId, plan });
}
```

The injected `ExecutionPort<Spec>` handles `submit`, `claim`, `renew`, `report`, `prepareOperation`, `authorizeDispatch`, `receipt` and `getRun`. It owns durable state, identity checks, authorization, idempotency and recovery. A confirmed response can contain a denied dispatch or a business failure. An `unknown` command result requires checking the original command or operation. A confirmed `permitted: true` response authorizes one external call. An aborted wait can leave the original command in progress.

`validatePlan` checks dependency and output references, unique step identities and acyclicity. `decideWorkerLoss` consumes the current deadline in epoch milliseconds, retry budget and persisted operation status. `decideReceipt` consumes evidence already bound and verified by the authority. Read current facts and apply each decision within the same transaction. The caller retains the original operation identity and external job reference through reconciliation, a verified safe retry and artifact retrieval.

Use `Receipt.notSent` with `FAILED`, `NONE`, the dispatch generation and an evidence reference when the original call is proven unsent and unable to take effect. Provide the original dispatch lease or an effective reconciliation lease. The authority validates the evidence and checks the remaining authorization and retry budget.

Personal Agent binds these calls to its existing work ports and authorized execution query. See the repository's `docs/specs/execution.md` for the Host mapping and recovery contract.
