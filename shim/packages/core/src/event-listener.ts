import type { SuiClientTypes } from '@mysten/sui/client';
import type { SuiGraphQLClient } from './sui-client.js';
import type { SuiGrpcClient } from './sui-client.js';
import { decodeEscrowEvent, escrowEventType } from './escrow-events.js';
import type { RedeemRequestReceived } from './escrow-events.js';

export type RedeemRequestHandler = (request: RedeemRequestReceived) => void;

const RECONNECT_INITIAL_MS = 2_000;
const RECONNECT_MAX_MS = 30_000;
// The contract decides whether a request can still be accepted; this skips those that surely
// can't, with some room for clock differences.
const STALE_REQUEST_MS = 5_000;
// The indexer trails the live stream by about a second. This long after the stream started, the
// indexer knows every request from before.
const INDEXER_LAG_MS = 3_000;

/** Reports each redeem request addressed to this AS once, including open ones from before the start. */
export class EventListener {
  readonly #graphql: SuiGraphQLClient;
  readonly #grpc: SuiGrpcClient;
  readonly #typePackageId: string;
  readonly #ownIa: () => bigint | undefined;
  readonly #onRedeem: RedeemRequestHandler;
  /** The requests already reported, with the time from which the buyer can take the assets back. */
  readonly #reported = new Map<string, number>();
  #backoff = RECONNECT_INITIAL_MS;
  #stopped = false;

  /** ownIa is asked for each request, because the AS can register while this is running. */
  constructor(
    graphqlClient: SuiGraphQLClient,
    grpcClient: SuiGrpcClient,
    typePackageId: string,
    ownIa: () => bigint | undefined,
    onRedeem: RedeemRequestHandler,
  ) {
    this.#graphql = graphqlClient;
    this.#grpc = grpcClient;
    this.#typePackageId = typePackageId;
    this.#ownIa = ownIa;
    this.#onRedeem = onRedeem;
  }

  start(): void {
    void this.#mainLoop();
  }

  stop(): void {
    this.#stopped = true;
  }

  #decode(eventType: string | undefined, bytes: Uint8Array | undefined): RedeemRequestReceived | undefined {
    const event = decodeEscrowEvent(this.#typePackageId, eventType, bytes);
    return event?.kind === 'received' ? event : undefined;
  }

  #isNew(event: RedeemRequestReceived): boolean {
    return event.ia === this.#ownIa() && !this.#reported.has(event.requestObjectId);
  }

  #report(event: RedeemRequestReceived): void {
    if (this.#stopped || !this.#isNew(event)) return;
    // Catching up skips stale requests, so they needn't be remembered.
    for (const [id, reclaimableAtMs] of this.#reported) if (isStale(reclaimableAtMs)) this.#reported.delete(id);
    this.#reported.set(event.requestObjectId, event.reclaimableAtMs);
    this.#onRedeem(event);
  }

  // ----- catch-up (GraphQL) ------------------------------------------------

  /** Report the requests that are still open. Reads the newest first and stops at the first stale one. */
  async #catchUp(): Promise<void> {
    const recent: RedeemRequestReceived[] = [];
    let before: string | null = null;
    try {
      read: for (;;) {
        const page: SuiClientTypes.ListEventsResponse = await this.#graphql.listEvents({
          filter: { eventType: escrowEventType(this.#typePackageId, 'RedeemRequestReceived') },
          order: 'descending',
          before,
          limit: 50,
        });
        for (const { eventType, bcs } of page.events) {
          const event = this.#decode(eventType, bcs);
          if (!event) continue;
          if (isStale(event.reclaimableAtMs)) break read;
          if (this.#isNew(event)) recent.push(event);
        }
        if (!page.hasNextPage || !page.endCursor) break;
        before = page.endCursor;
      }
      if (recent.length === 0) return;
      // The escrow object is deleted when a request ends. Asking the AS again about one that an
      // earlier run answered would allocate a second reservation.
      const { objects } = await this.#graphql.getObjects({ objectIds: recent.map(e => e.requestObjectId) });
      const open = recent.filter((_, i) => !(objects[i] instanceof Error));
      // The oldest has the least time left.
      for (const event of open.reverse()) this.#report(event);
    } catch (err) {
      console.error('[EventListener] catch-up error:', err);
    }
  }

  // ----- gRPC real-time subscription ----------------------------------------

  async #subscribe(): Promise<void> {
    const stream = this.#grpc.subscriptionService.subscribeCheckpoints({
      readMask: { paths: ['transactions.events'] },
    });

    let connected = false;
    for await (const { checkpoint } of stream.responses) {
      if (this.#stopped) return;
      if (!connected) {
        connected = true;
        this.#backoff = RECONNECT_INITIAL_MS;
        setTimeout(() => void this.#catchUp(), INDEXER_LAG_MS);
      }
      for (const tx of checkpoint?.transactions ?? []) {
        for (const e of tx.events?.events ?? []) {
          const event = this.#decode(e.eventType, e.contents?.value);
          if (event) this.#report(event);
        }
      }
    }
    throw new Error('the stream ended');
  }

  // ----- main loop ----------------------------------------------------------

  async #mainLoop(): Promise<void> {
    while (!this.#stopped) {
      // Report at once what the indexer already knows. Requests between that and the start of the
      // stream follow in the second catch-up.
      void this.#catchUp();
      try {
        console.log('[EventListener] Connecting to gRPC subscription');
        await this.#subscribe();
      } catch (err) {
        if (this.#stopped) return;
        console.error(`[EventListener] gRPC stream error, reconnecting in ${this.#backoff}ms:`, err);
        await sleep(this.#backoff);
        this.#backoff = Math.min(this.#backoff * 2, RECONNECT_MAX_MS);
      }
    }
  }
}

function isStale(reclaimableAtMs: number): boolean {
  return reclaimableAtMs + STALE_REQUEST_MS < Date.now();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
