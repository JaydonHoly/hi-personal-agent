export type ReplyRoute = Readonly<{
  connectorId: string;
  conversationRef: string;
  threadRef?: string;
  replyToRef?: string;
}>;

export type VerifiedInput = Readonly<{
  participantRef: string;
  sourceMessageKey: string;
  replyRoute: ReplyRoute;
  text: string;
  refs: readonly Readonly<{ kind: string; id: string; versionId?: string }>[];
}>;

export type IntakeResult =
  | { kind: 'committed'; inputId: string; receivedSeq: string }
  | { kind: 'duplicate'; inputId: string; receivedSeq: string }
  | { kind: 'rejected'; code: string }
  | { kind: 'unavailable'; retryAfterMs?: number }
  | { kind: 'unknown' };

export type DeliveryPermit = Readonly<{
  operationId: string;
  dispatchGeneration: string;
  target: ReplyRoute;
  payload: Readonly<{ text: string; artifactVersionIds: readonly string[] }>;
}>;

export type DeliveryEvidence =
  | { kind: 'accepted'; evidenceRef: string; platformMessageId?: string }
  | { kind: 'not-sent'; code: string; retryable: boolean }
  | { kind: 'unknown'; reason: string };

export type DeliveryClaim = Readonly<{
  operationId: string;
  attemptId: string;
  leaseToken: string;
  commandId: string;
}>;

export type NotDispatched =
  | { kind: 'not-permitted'; reason: string }
  | { kind: 'authorization-unknown'; operationId: string };

export type DispatchResult = { kind: 'permitted'; permit: DeliveryPermit } | NotDispatched;

export type PublishResult =
  | { kind: 'evidence'; operationId: string; dispatchGeneration: string; evidence: DeliveryEvidence }
  | NotDispatched;

export interface GatewayPorts {
  admit(input: VerifiedInput, signal: AbortSignal): Promise<IntakeResult>;
  authorizeDispatch(claim: DeliveryClaim, signal: AbortSignal): Promise<DispatchResult>;
  send(permit: DeliveryPermit, signal: AbortSignal): Promise<DeliveryEvidence>;
}

export interface Gateway {
  receive(input: VerifiedInput, signal: AbortSignal): Promise<IntakeResult>;
  publish(claim: DeliveryClaim, signal: AbortSignal): Promise<PublishResult>;
}

export function createGateway(ports: GatewayPorts): Gateway {
  return {
    async receive(input, signal) {
      if (signal.aborted) return { kind: 'unavailable' };
      return ports.admit(input, signal);
    },

    async publish(claim, signal) {
      if (signal.aborted) return { kind: 'not-permitted', reason: 'ABORTED' };
      const dispatch = await ports.authorizeDispatch(claim, signal);
      if (dispatch.kind !== 'permitted') return dispatch;

      const { permit } = dispatch;
      if (permit.operationId !== claim.operationId) {
        throw new Error('Dispatch permit does not match the claimed operation');
      }
      const evidence: DeliveryEvidence = signal.aborted
        ? { kind: 'not-sent', code: 'ABORTED', retryable: true }
        : await ports.send(permit, signal);
      return {
        kind: 'evidence',
        operationId: permit.operationId,
        dispatchGeneration: permit.dispatchGeneration,
        evidence,
      };
    },
  };
}
