import type { SuiGrpcClient } from './sui-client.js';
import { decodeEscrowEvent } from './escrow-events.js';
import type { EscrowEvent } from './escrow-events.js';

/**
 * Live events of the redemption escrow. Open it before submitting the redeem transaction, so
 * that the AS's answer cannot arrive unnoticed: events are kept until someone asks for them,
 * because the request's object ID is known only once the transaction was executed.
 */
export interface EscrowEventStream {
  /** Resolves once the checkpoint subscription is established. */
  ready: Promise<void>;
  /**
   * The next event of this request, or undefined if none arrives within timeoutMs. A broken
   * stream looks the same as an AS that doesn't answer; findRedemptionOutcome tells them apart.
   */
  next(requestObjectId: string, timeoutMs: number): Promise<EscrowEvent | undefined>;
  close(): void;
}

export class DeliveryListener {
  readonly #grpc: SuiGrpcClient;

  constructor(grpcClient: SuiGrpcClient) {
    this.#grpc = grpcClient;
  }

  open(typePackageId: string): EscrowEventStream {
    const abortController = new AbortController();
    const stream = this.#grpc.subscriptionService.subscribeCheckpoints(
      { readMask: { paths: ['transactions.events'] } },
      { abort: abortController.signal },
    );
    // The server sends the response headers once the subscription is in place;
    // checkpoints after that point are guaranteed to reach this stream.
    const ready = stream.headers.then(() => undefined);
    ready.catch(() => {});

    const events: EscrowEvent[] = [];
    let wake: (() => void) | undefined;

    void (async () => {
      try {
        for await (const { checkpoint } of stream.responses) {
          for (const tx of checkpoint?.transactions ?? []) {
            for (const e of tx.events?.events ?? []) {
              const event = decodeEscrowEvent(typePackageId, e.eventType, e.contents?.value);
              if (event) events.push(event);
            }
          }
          wake?.();
        }
      } catch (err) {
        if (!abortController.signal.aborted) console.error('[DeliveryListener] stream error:', err);
      }
    })();

    return {
      ready,
      async next(requestObjectId, timeoutMs) {
        const deadline = performance.now() + timeoutMs;
        for (;;) {
          const i = events.findIndex(e => e.kind !== 'received' && e.requestObjectId === requestObjectId);
          if (i >= 0) return events.splice(i, 1)[0];
          const remaining = deadline - performance.now();
          if (remaining <= 0) return undefined;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, remaining);
            wake = () => { clearTimeout(timer); resolve(); };
          });
          wake = undefined;
        }
      },
      close: () => abortController.abort(),
    };
  }
}
