import type { Keypair } from '@mysten/sui/cryptography';
import type { Transaction } from '@mysten/sui/transactions';
import type { DeliveryListener } from './delivery-listener.js';
import { RedemptionRejectedError, RedemptionTimeoutError, SuiTransactionError } from './errors.js';
import { decodeEscrowEvent, findRedemptionOutcome } from './escrow-events.js';
import type { EscrowEvent, ReservationDelivered } from './escrow-events.js';
import { executeTransaction } from './execute.js';
import { buildReclaimAssets } from './package/escrow.js';
import type { SuiGraphQLClient } from './sui-client.js';

const RECLAIM_RETRY_MS = 1_000;

export interface RedeemFromAsParams {
  client: SuiGraphQLClient;
  listener: DeliveryListener;
  signer: Keypair;
  packageId: string;
  /** Built by buildRedeem or buildRedeemPair. */
  tx: Transaction;
  /** When to stop trying to get either the reservation or the assets back. */
  timeoutMs: number;
}

/**
 * Redeem assets and wait for the AS. Returns the delivered reservation. If the AS declines or
 * doesn't answer in time, the assets go back to the buyer and this throws
 * RedemptionRejectedError or RedemptionTimeoutError.
 */
export async function redeemFromAs(params: RedeemFromAsParams): Promise<ReservationDelivered> {
  const { client, listener, signer, packageId } = params;
  const giveUpAt = performance.now() + params.timeoutMs;
  const stream = listener.open(packageId);
  try {
    await stream.ready;
    const result = await executeTransaction(client, signer, params.tx);
    const request = result.events
      .map(e => decodeEscrowEvent(packageId, e.eventType, e.bcs))
      .find(e => e?.kind === 'received');
    if (request?.kind !== 'received') {
      throw new SuiTransactionError('The redeem transaction opened no redeem request', result.digest);
    }
    const id = request.requestObjectId;

    // Waiting starts after the transaction was executed, so it ends after the deadline on chain.
    let waitMs = request.acceptWindowMs;
    for (;;) {
      const event = await stream.next(id, waitMs);
      if (event?.kind === 'accepted') {
        waitMs = request.acceptLockMs;
        continue;
      }
      if (event) return deliveredOrThrow(event);

      try {
        await executeTransaction(client, signer, buildReclaimAssets({ packageId, redeemRequestId: id }), { attempts: 1 });
      } catch (err) {
        // Either the request is (still) locked, or it ended and the stream missed it.
        const outcome = await findRedemptionOutcome(client, packageId, id).catch(() => undefined);
        if (outcome) return deliveredOrThrow(outcome);
        if (performance.now() > giveUpAt) {
          throw new RedemptionTimeoutError(
            `The AS did not deliver the reservation in time and reclaiming the assets failed. They are still in escrow in redeem request ${id}`,
            { cause: err },
          );
        }
        waitMs = RECLAIM_RETRY_MS;
        continue;
      }
      throw assetsReturned();
    }
  } finally {
    stream.close();
  }
}

function assetsReturned(): RedemptionTimeoutError {
  return new RedemptionTimeoutError('The AS did not deliver the reservation in time. The assets were returned');
}

function deliveredOrThrow(event: EscrowEvent): ReservationDelivered {
  if (event.kind === 'delivered') return event;
  if (event.kind === 'rejected') throw new RedemptionRejectedError(event.error);
  throw assetsReturned();
}
