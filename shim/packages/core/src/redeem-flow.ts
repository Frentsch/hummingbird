import type { Keypair } from '@mysten/sui/cryptography';
import type { Transaction } from '@mysten/sui/transactions';
import type { DeliveryListener, EscrowEventStream } from './delivery-listener.js';
import { RedemptionRejectedError, RedemptionTimeoutError, SuiTransactionError } from './errors.js';
import { decodeEscrowEvent, findRedemptionOutcome } from './escrow-events.js';
import type { EscrowEvent, RedeemRequestAccepted, ReservationDelivered } from './escrow-events.js';
import type { OpenRedeemRequest } from './escrow-requests.js';
import { executeTransaction } from './execute.js';
import { errorMessage } from './explain-error.js';
import { buildReclaimAssets } from './package/escrow.js';
import type { SuiGraphQLClient } from './sui-client.js';

const RECLAIM_RETRY_MS = 1_000;

interface EscrowParams {
  client: SuiGraphQLClient;
  listener: DeliveryListener;
  signer: Keypair;
  packageId: string;
  typePackageId: string;
  /** When to stop trying to get either the reservation or the assets back. */
  timeoutMs: number;
}

export interface RedeemFromAsParams extends EscrowParams {
  /** Built by buildRedeem or buildRedeemPair. */
  tx: Transaction;
}

/**
 * Redeem assets and wait for the AS. Returns the delivered reservation. If the AS declines or
 * doesn't answer in time, the assets go back to the buyer and this throws
 * RedemptionRejectedError or RedemptionTimeoutError.
 */
export async function redeemFromAs(params: RedeemFromAsParams): Promise<ReservationDelivered> {
  const giveUpAt = performance.now() + params.timeoutMs;
  const stream = params.listener.open(params.typePackageId);
  try {
    await stream.ready;
    // The answer comes from the fullnode's event stream, often before the indexer knows the request.
    // A reclaim waits for the indexer itself, like any later transaction of this wallet.
    const result = await executeTransaction(params.client, params.signer, params.tx, { waitUntilVisible: false });
    const request = result.events
      .map(e => decodeEscrowEvent(params.typePackageId, e.eventType, e.bcs))
      .find(e => e?.kind === 'received');
    if (request?.kind !== 'received') {
      throw new SuiTransactionError('The redeem transaction opened no redeem request', result.digest);
    }
    // Both waits start after their transaction was executed, so they end after the deadline on
    // chain, whatever this clock says.
    return await waitOrReclaim(params, stream, request.requestObjectId, giveUpAt,
      request.acceptWindowMs, () => request.acceptLockMs);
  } finally {
    stream.close();
  }
}

export interface ResumeRedemptionParams extends EscrowParams {
  request: OpenRedeemRequest;
}

/**
 * Finish a redemption that an earlier run left in escrow: wait for the AS as long as it still
 * has time, then take the assets back. Ends like redeemFromAs.
 */
export async function resumeRedemption(params: ResumeRedemptionParams): Promise<ReservationDelivered> {
  const { request } = params;
  const giveUpAt = performance.now() + params.timeoutMs;
  const stream = params.listener.open(params.typePackageId);
  try {
    await stream.ready;
    // Compares with this machine's clock. If that is ahead, the reclaim fails and is retried.
    const untilReclaimable = (atMs: number) => Math.max(0, atMs - Date.now());
    return await waitOrReclaim(params, stream, request.requestObjectId, giveUpAt,
      untilReclaimable(request.reclaimableAtMs), (e) => untilReclaimable(e.reclaimableAtMs));
  } finally {
    stream.close();
  }
}

/** Wait for the request to end. Reclaims the assets if nothing happens for waitMs. */
async function waitOrReclaim(
  { client, signer, packageId, typePackageId }: EscrowParams,
  stream: EscrowEventStream,
  id: string,
  giveUpAt: number,
  waitMs: number,
  waitOnceAccepted: (event: RedeemRequestAccepted) => number,
): Promise<ReservationDelivered> {
  for (;;) {
    const event = await stream.next(id, waitMs);
    if (event?.kind === 'accepted') {
      waitMs = waitOnceAccepted(event);
      continue;
    }
    if (event) return deliveredOrThrow(event);

    try {
      await executeTransaction(client, signer, buildReclaimAssets({ packageId, redeemRequestId: id }), { attempts: 1 });
    } catch (err) {
      // Either the request is (still) locked, or it ended and the stream missed it.
      const outcome = await findRedemptionOutcome(client, typePackageId, id).catch(() => undefined);
      if (outcome) return deliveredOrThrow(outcome);
      if (performance.now() > giveUpAt) {
        throw new RedemptionTimeoutError(
          `The AS did not deliver the reservation in time and reclaiming the assets failed: ${errorMessage(err)}. They are still in escrow in redeem request ${id}`,
          { cause: err },
        );
      }
      waitMs = RECLAIM_RETRY_MS;
      continue;
    }
    throw assetsReturned();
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
