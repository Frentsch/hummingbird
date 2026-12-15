import type { SuiGraphQLClient } from './sui-client.js';
import type { SuiGrpcClient } from './sui-client.js';
import { decodeEscrowEvent, escrowEventType } from './escrow-events.js';
import type { RedeemRequestReceived } from './escrow-events.js';

export type RedeemRequestHandler = (request: RedeemRequestReceived) => void;

const RECONNECT_INITIAL_MS = 2_000;
const RECONNECT_MAX_MS = 30_000;
// Catching up replays old requests. The contract decides whether one can still be accepted;
// this skips those that surely can't, with some room for clock differences. Trying them all
// would take up the time of the requests that still can.
const STALE_REQUEST_MS = 5_000;

/** Reports the redeem requests addressed to this AS. A request can be reported twice. */
export class EventListener {
  readonly #graphql: SuiGraphQLClient;
  readonly #grpc: SuiGrpcClient;
  readonly #packageId: string;
  readonly #myAddress: string;
  readonly #onRedeem: RedeemRequestHandler;
  //TODO persist the cursor so that old events don't get looked at again.
  // They are skipped as stale, but it could become a large overhead.
  #cursor: string | null = null;
  #stopped = false;

  constructor(
    graphqlClient: SuiGraphQLClient,
    grpcClient: SuiGrpcClient,
    packageId: string,
    myAddress: string,
    onRedeem: RedeemRequestHandler,
  ) {
    this.#graphql = graphqlClient;
    this.#grpc = grpcClient;
    this.#packageId = packageId;
    this.#myAddress = myAddress.toLowerCase();
    this.#onRedeem = onRedeem;
  }

  start(): void {
    void this.#mainLoop();
  }

  stop(): void {
    this.#stopped = true;
  }

  #handle(eventType: string | undefined, bytes: Uint8Array | undefined, skipStale: boolean): void {
    const event = decodeEscrowEvent(this.#packageId, eventType, bytes);
    if (event?.kind !== 'received' || event.issuer.toLowerCase() !== this.#myAddress) return;
    if (skipStale && event.reclaimableAtMs + STALE_REQUEST_MS < Date.now()) return;
    this.#onRedeem(event);
  }

  // ----- catch-up (GraphQL) ------------------------------------------------

  async #catchUp(): Promise<void> {
    for (;;) {
      const page = await this.#graphql.listEvents({
        filter: { eventType: escrowEventType(this.#packageId, 'RedeemRequestReceived') },
        after: this.#cursor,
        limit: 50,
      });
      for (const event of page.events) this.#handle(event.eventType, event.bcs, true);
      if (page.endCursor) this.#cursor = page.endCursor;
      if (!page.hasNextPage) break;
    }
  }

  // ----- gRPC real-time subscription ----------------------------------------

  async #subscribe(): Promise<void> {
    const stream = this.#grpc.subscriptionService.subscribeCheckpoints({
      readMask: { paths: ['transactions.events'] },
    });

    for await (const { checkpoint } of stream.responses) {
      if (this.#stopped) return;
      for (const tx of checkpoint?.transactions ?? []) {
        for (const event of tx.events?.events ?? []) this.#handle(event.eventType, event.contents?.value, false);
      }
    }
  }

  // ----- main loop ----------------------------------------------------------

  async #mainLoop(): Promise<void> {
    let backoff = RECONNECT_INITIAL_MS;
    while (!this.#stopped) {
      // catch up on missed events since last cursor
      try {
        await this.#catchUp();
      } catch (err) {
        console.error('[EventListener] catch-up error:', err);
      }

      // stream new events in real time
      try {
        console.log('[EventListener] Connecting to gRPC subscription');
        await this.#subscribe();
        backoff = RECONNECT_INITIAL_MS;
      } catch (err) {
        if (this.#stopped) return;
        console.error(`[EventListener] gRPC stream error, reconnecting in ${backoff}ms:`, err);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, RECONNECT_MAX_MS);
      }
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
