import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const key = (...parts) => JSON.stringify(parts);

// Test authority for one workspace. It never runs inside the gateway process.
export class GatewayAuthority {
  #path;
  #workspaceId;
  #commitSeq = 0;
  inputs = new Map();
  receivers = new Map();
  checkpoints = new Map();
  dispositions = new Map();
  deliveries = new Map();

  constructor(path, workspaceId = 'personal') {
    this.#path = path;
    this.#workspaceId = workspaceId;
    if (!existsSync(path)) return;
    for (const line of readFileSync(path, 'utf8').trimEnd().split('\n')) {
      const commit = JSON.parse(line);
      if (commit.workspaceId !== workspaceId || commit.commitSeq !== String(this.#commitSeq + 1)) {
        throw Error('Fixture log does not belong to this workspace history');
      }
      this[commit.collection].set(commit.key, commit.value);
      this.#commitSeq++;
    }
  }

  #commit(collection, key, value) {
    const commit = { schemaVersion: 1, workspaceId: this.#workspaceId, streamEpoch: `fixture-${this.#workspaceId}`,
      commitSeq: String(this.#commitSeq + 1), collection, key, value };
    appendFileSync(this.#path, JSON.stringify(commit) + '\n', { encoding: 'utf8', flush: true });
    this[collection].set(key, value);
    this.#commitSeq++;
  }

  admit(input) {
    const source = key(input.replyRoute.connectorId, input.sourceMessageKey);
    const previous = this.inputs.get(source);
    if (previous) {
      return JSON.stringify(previous.input) === JSON.stringify(input)
        ? { kind: 'duplicate', ...previous.receipt }
        : { kind: 'rejected', code: 'IDEMPOTENCY_CONFLICT' };
    }
    const id = String(this.inputs.size + 1);
    const receipt = { inputId: id, receivedSeq: id };
    this.#commit('inputs', source, { input, receipt });
    return { kind: 'committed', ...receipt };
  }

  activate(connector, generation) {
    this.#commit('receivers', connector, generation);
  }

  checkpoint(connector, stream) {
    return this.checkpoints.get(key(connector, stream)) ?? null;
  }

  recordDisposition(connector, source, code) {
    const identity = key(connector, source);
    if (!this.dispositions.has(identity)) this.#commit('dispositions', identity, { source, code });
  }

  advance(connector, generation, stream, expectedVersion, cursor) {
    const version = this.checkpoint(connector, stream)?.version ?? '0';
    if (this.receivers.get(connector) !== generation || version !== expectedVersion) return null;
    const checkpoint = { cursor, version: String(Number(version) + 1) };
    this.#commit('checkpoints', key(connector, stream), checkpoint);
    return checkpoint;
  }

  finalize(turnId, replyInputId, text) {
    const operationId = `operation-${this.#workspaceId}-${turnId}`;
    if (!this.deliveries.has(operationId)) {
      const original = [...this.inputs.values()].find(({ receipt }) => receipt.inputId === replyInputId);
      this.#commit('deliveries', operationId, {
        target: original.input.replyRoute, payload: { text, artifactVersionIds: [] }, state: 'PREPARED',
      });
    }
    return { operationId, attemptId: turnId, leaseToken: `lease-${turnId}`, commandId: `dispatch-${turnId}` };
  }

  authorize(connector, generation, claim) {
    if (claim.leaseToken !== `lease-${claim.attemptId}`) return { kind: 'not-permitted', reason: 'LEASE_STALE' };
    const row = this.deliveries.get(claim.operationId);
    if (!row || row.target.connectorId !== connector || row.state !== 'PREPARED' || this.receivers.get(connector) !== generation) {
      return { kind: 'not-permitted', reason: 'DISPATCH_NOT_AVAILABLE' };
    }
    const { target, payload } = row;
    this.#commit('deliveries', claim.operationId, { ...row, state: 'DISPATCHED', dispatchGeneration: generation });
    return { kind: 'permitted', permit: { operationId: claim.operationId, dispatchGeneration: generation, target, payload } };
  }

  report({ operationId, dispatchGeneration, evidence }) {
    const row = this.deliveries.get(operationId);
    if (!row || row.dispatchGeneration !== dispatchGeneration) throw Error('Receipt does not reference an authorized operation');
    if (row.state === 'RESOLVED' && evidence.kind === 'unknown') return { status: row.state };
    const state = evidence.kind === 'unknown' ? 'RECONCILE' : 'RESOLVED';
    this.#commit('deliveries', operationId, { ...row, state, evidence });
    return { status: state };
  }
}
