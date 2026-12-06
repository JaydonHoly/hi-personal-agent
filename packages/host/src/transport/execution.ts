import { createExecution, validatePlan } from '@personal-agent/execution-sdk';
import type { Claim, Execution, ExecutionPage, ExecutionResult, ExecutionRunQuery, OperationRef, RunRef } from '@personal-agent/execution-sdk';
import { ProtocolError } from '@personal-agent/protocol';
import type { HostCalls, WorkClaim, WorkSpec } from '@personal-agent/protocol';

type WorkMethod = Extract<keyof HostCalls, `work.${string}`>;
type WorkTransport = <M extends WorkMethod>(
  method: M, request: HostCalls[M]['request'], signal?: AbortSignal,
) => Promise<HostCalls[M]['response']>;
const sameRun = (a: RunRef, b: RunRef) =>
  a.runId === b.runId && a.taskId === b.taskId && a.revisionNo === b.revisionNo;

const operationRef = ({ operationId, status, dispatchGeneration, externalRef }: NonNullable<WorkClaim['existingOperation']>): OperationRef =>
  ({ operationId, status: status as OperationRef['status'], dispatchGeneration,
    ...(externalRef !== undefined ? { externalRef } : {}) });

function sdkClaim(claim: WorkClaim): Claim<WorkSpec> {
  const { work, workId, purpose, attemptId, generation, expiresAt, leaseToken, checkpointVersionId, existingOperation } = claim;
  return { workId, spec: work, purpose, attemptId, generation, expiresAt, leaseToken,
    ...(work.kind === 'STEP' || work.kind === 'PLAN' ?
      { run: { taskId: work.taskId, runId: work.runId, revisionNo: work.revisionNo } } : {}),
    ...(work.kind === 'STEP' ? { stepId: workId } : {}),
    ...(checkpointVersionId !== undefined ? { checkpointVersionId } : {}),
    ...(existingOperation ? { existingOperation: operationRef(existingOperation) } : {}) };
}

async function result<T>(call: () => Promise<T>, read = false): Promise<ExecutionResult<T>> {
  try {
    return { kind: 'confirmed', value: await call() };
  } catch (error) {
    if (error instanceof ProtocolError && error.code !== 'COMMIT_UNKNOWN') {
      if (error.code === 'UNAVAILABLE' || error.code === 'RATE_LIMITED') {
        return error.retryAfterMs === undefined ? { kind: 'unavailable' } : { kind: 'unavailable', retryAfterMs: error.retryAfterMs };
      }
      return { kind: 'rejected', code: error.code };
    }
    return read ? { kind: 'unavailable' } : { kind: 'unknown' };
  }
}

/** Bind an authenticated worker port and a separately authorized run query. */
export function createHostExecution(call: WorkTransport, query?: ExecutionRunQuery, planner?: Claim<WorkSpec>): Execution<WorkSpec> {
  const handlers: Execution<WorkSpec> = {
    submit: ({ commandId, plan }, signal) => {
      if (planner?.spec.kind !== 'PLAN') return Promise.resolve({ kind: 'rejected', code: 'FORBIDDEN' });
      const { taskId, runId, revisionNo } = plan.run;
      const run = { taskId, runId, revisionNo };
      if (!sameRun(planner.spec, run)) return Promise.resolve({ kind: 'rejected', code: 'STATE_CONFLICT' });
      if (!validatePlan(plan, new Set(planner.spec.acceptance.outputs.map(output => output.key))).valid) {
        return Promise.resolve({ kind: 'rejected', code: 'BAD_REQUEST' });
      }
      const { attemptId, leaseToken } = planner;
      return result(async () => {
        const report = await call('work.report', {
          commandId, attemptId, leaseToken, outcome: 'SUCCEEDED', planRun: run, result: { steps: plan.steps },
        }, signal);
        if (report.status !== 'SUCCEEDED') throw new ProtocolError('STATE_CONFLICT', 'Plan was not submitted');
        return { run };
      });
    },
    claim: (request, signal) => result(async () => {
      const claim = await call('work.claim', request, signal);
      return claim ? sdkClaim(claim) : null;
    }),
    renew: (request, signal) => result(() => call('work.renew', request, signal)),
    report: (request, signal) => result(() => call('work.report', request, signal)),
    prepareOperation: (request, signal) => result(async () => {
      const prepared = await call('work.prepareOperation', { ...request, operationSnapshot: true }, signal);
      if (prepared.dispatchGeneration === undefined) throw new Error('Prepared operation has no dispatch generation');
      return { ...operationRef({ ...prepared, dispatchGeneration: prepared.dispatchGeneration }),
        paramsDigest: prepared.paramsDigest, ...(prepared.approvalId !== undefined ? { approvalId: prepared.approvalId } : {}) };
    }),
    authorizeDispatch: (request, signal) => result(async () => {
      const { permitted, operationId, dispatchGeneration, params, status } = await call('work.authorizeDispatch', request, signal);
      return permitted ? { permitted, operationId, dispatchGeneration, params } : { permitted, operationId, status };
    }),
    receipt: (request, signal) => result(async () => {
      const { status } = await call('work.receipt', request, signal);
      return { status: status as OperationRef['status'] };
    }),
    getRun: ({ run, cursor }, signal) => result(async () => {
      if (!query) throw new ProtocolError('FORBIDDEN', 'Run query access is not bound');
      const page = await query(run.runId, cursor, signal);
      if (!sameRun(page.run, run)) throw new ProtocolError('NOT_FOUND', 'Execution does not match the requested task and revision');
      return page;
    }, true),
  };
  return createExecution((method, request, signal) => handlers[method](request, signal));
}

type WorkspaceFetch = (path: string, init: RequestInit) => Promise<Response>;

async function responseBody(response: Response): Promise<unknown> {
  if (response.status === 204) return null;
  const body = await response.json();
  if (response.ok) return body;
  const { code, message, currentVersion, retryAfterMs } = body.error;
  if (typeof code !== 'string') throw new Error('Host did not return a protocol error');
  throw new ProtocolError(code, message, currentVersion, retryAfterMs);
}

/** The supplied fetch is scoped to the workspace API and carries the worker credential. */
export function httpWorkTransport(workerId: string, fetch: WorkspaceFetch): WorkTransport {
  const attempt = (id: string, action: string) => `/attempts/${encodeURIComponent(id)}/${action}`;
  const operation = (id: string, action: string) => `/operations/${encodeURIComponent(id)}/${action}`;
  const paths: { [M in WorkMethod]: (request: HostCalls[M]['request']) => string } = {
    'work.claim': () => `/workers/${encodeURIComponent(workerId)}/claims`,
    'work.renew': request => attempt(request.attemptId, 'renew'),
    'work.report': request => attempt(request.attemptId, 'report'),
    'work.prepareOperation': request => attempt(request.attemptId, 'prepare-operation'),
    'work.authorizeDispatch': request => operation(request.operationId, 'dispatch'),
    'work.receipt': request => operation(request.operationId, 'receipts'),
  };
  return async (method, request, signal) => {
    const body = await responseBody(await fetch(paths[method](request), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request), signal,
    }));
    if (method === 'work.claim' && body !== null) {
      const { spec, ...claim } = body as Omit<WorkClaim, 'work'> & { spec: WorkSpec };
      return { ...claim, work: spec } as HostCalls[typeof method]['response'];
    }
    return body as HostCalls[typeof method]['response'];
  };
}

/** The supplied fetch uses workspace query access. A worker credential grants no run query access. */
export function httpRunQuery(fetch: WorkspaceFetch): ExecutionRunQuery {
  return async (runId, cursor, signal) => {
    const query = new URLSearchParams({ view: 'steps' });
    if (cursor !== undefined) query.set('cursor', cursor);
    const page = await responseBody(await fetch(`/runs/${encodeURIComponent(runId)}/trace?${query}`, { signal })) as ExecutionPage | null;
    if (!page?.run?.runId || !page.mode || !Array.isArray(page.items)) {
      throw new ProtocolError('UNSUPPORTED_CAPABILITY', 'Host did not provide the execution steps view');
    }
    return page;
  };
}
