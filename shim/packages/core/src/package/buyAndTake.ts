import { Transaction } from '@mysten/sui/transactions';
import type { TransactionArgument } from '@mysten/sui/transactions';
import { DEFAULT_COIN_TYPE, moveTarget } from './manifest.js';

export interface BuyAndTakeParams {
  packageId: string;
  globalRegistryId: string;
  interfaceObjectId: string;
  listingId: string;
  startTime: bigint;
  expTime: bigint;
  bandwidth: number;
  maxPrice: bigint;
  coinType: string;
  /** Receives the asset and, in its address balance, the unspent part of maxPrice. */
  buyer: string;
  /** Pay with this coin object instead of drawing maxPrice from the buyer's balance. */
  paymentCoinId?: string;
}

export function buildBuyAndTake(params: BuyAndTakeParams): Transaction {
  const tx = new Transaction();
  if (params.paymentCoinId) {
    // buy takes the payment by reference, so the coin keeps its change.
    addBuyAndTake(tx, params, tx.object(params.paymentCoinId));
    return tx;
  }
  // tx.coin draws from the address balance and/or coin objects, whichever holds the funds.
  const coin = tx.coin({ balance: params.maxPrice, type: params.coinType });
  addBuyAndTake(tx, params, coin);
  addReturnChange(tx, coin, params.coinType, params.buyer);
  return tx;
}

/**
 * Send what is left of a payment coin to the owner's address balance, instead of
 * leaving it behind as a new coin object after every purchase.
 */
export function addReturnChange(
  tx: Transaction,
  coin: TransactionArgument,
  coinType: string,
  owner: string,
): void {
  tx.moveCall({
    target: '0x2::coin::send_funds',
    typeArguments: [coinType],
    arguments: [coin, tx.pure.address(owner)],
  });
}

export function addBuyAndTake(
  tx: Transaction,
  params: Omit<BuyAndTakeParams, 'maxPrice' | 'paymentCoinId'>,
  coin: TransactionArgument,
): void {
  const asset = tx.moveCall({
    target: moveTarget(params.packageId, 'buy'),
    typeArguments: [params.coinType ?? DEFAULT_COIN_TYPE],
    arguments: [
      tx.object(params.globalRegistryId),
      tx.object(params.interfaceObjectId),
      tx.pure.id(params.listingId),
      tx.pure.u64(params.startTime),
      tx.pure.u64(params.expTime),
      tx.pure.u32(params.bandwidth),
      coin,
    ],
  });
  tx.transferObjects([asset], params.buyer);
}
