import { Transaction } from '@mysten/sui/transactions';
import { moveTarget } from './manifest.js';

export interface RedeemRequestParams {
  packageId: string;
  redeemRequestId: string;
}

/** The AS answers a request with an AsAuthCap that is valid for the AS of the assets. */
export interface AnswerParams extends RedeemRequestParams {
  asAuthCapId: string;
}

/** AS: lock the escrow so the buyer cannot reclaim the assets while the reservation is created. */
export function buildAcceptRedemption(params: AnswerParams): Transaction {
  const tx = new Transaction();
  tx.moveCall({
    target: moveTarget(params.packageId, 'acceptRedemption'),
    arguments: [tx.object(params.redeemRequestId), tx.object(params.asAuthCapId), tx.object.clock()],
  });
  return tx;
}

/** AS: decline the request, which returns the assets to the buyer. */
export function buildRejectRedemption(params: AnswerParams & { error: string }): Transaction {
  const tx = new Transaction();
  tx.moveCall({
    target: moveTarget(params.packageId, 'rejectRedemption'),
    arguments: [tx.object(params.redeemRequestId), tx.object(params.asAuthCapId), tx.pure.string(params.error), tx.object.clock()],
  });
  return tx;
}

/** Buyer: take the assets back once the AS ran out of time. */
export function buildReclaimAssets(params: RedeemRequestParams): Transaction {
  const tx = new Transaction();
  tx.moveCall({
    target: moveTarget(params.packageId, 'reclaimAssets'),
    arguments: [tx.object(params.redeemRequestId), tx.object.clock()],
  });
  return tx;
}
