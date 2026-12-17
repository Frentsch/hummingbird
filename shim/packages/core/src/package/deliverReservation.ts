import { Transaction } from '@mysten/sui/transactions';
import { buildAcceptRedemption } from './escrow.js';
import type { AnswerParams } from './escrow.js';
import { moveTarget } from './manifest.js';

export interface DeliverReservationParams extends AnswerParams {
  encryptedReservation: Uint8Array;
  resId: bigint,
  bwRounded: bigint,
  bwDataplaneEncoding: number,
}

export function buildDeliverReservation(params: DeliverReservationParams): Transaction {
  const tx = new Transaction();
  addDelivery(tx, params);
  return tx;
}

function addDelivery(tx: Transaction, params: DeliverReservationParams): void {
  tx.moveCall({
    target: moveTarget(params.packageId, 'deliverReservation'),
    arguments: [
      tx.object(params.redeemRequestId),
      tx.object(params.asAuthCapId),
      tx.pure.vector('u8', Array.from(params.encryptedReservation)),
      tx.pure.u64(params.resId),
      tx.pure.u64(params.bwRounded),
      tx.pure.u32(params.bwDataplaneEncoding),
      tx.object.clock(),
    ],
  });
}

/**
 * AS: accept the request and deliver at once. Only works within the accept window, during which the
 * buyer can't reclaim the assets.
 */
export function buildAcceptAndDeliver(params: DeliverReservationParams): Transaction {
  const tx = buildAcceptRedemption(params);
  addDelivery(tx, params);
  return tx;
}
