import { Transaction } from '@mysten/sui/transactions';
import type { TransactionResult } from '@mysten/sui/transactions';
import { moveTarget } from './manifest.js';

export interface DelistAndTakeParams {
  packageId: string;
  globalRegistryId: string;
  interfaceObjectId: string;
  listingId: string;
  sellerAuthTokenId: string;
  coinType: string;
}

/** Take the asset out of its listing and give it to `owner`. */
export function buildDelistAndTake(params: DelistAndTakeParams & { owner: string }): Transaction {
  const tx = new Transaction();
  tx.transferObjects([addDelist(tx, params)], params.owner);
  return tx;
}

export function buildDelistAndDestroy(params: DelistAndTakeParams): Transaction {
  const tx = new Transaction();
  tx.moveCall({ target: moveTarget(params.packageId, 'destroy'), arguments: [addDelist(tx, params)] });
  return tx;
}

function addDelist(tx: Transaction, params: DelistAndTakeParams): TransactionResult {
  return tx.moveCall({
    target: moveTarget(params.packageId, 'delist'),
    typeArguments: [params.coinType],
    arguments: [
      tx.object(params.globalRegistryId),
      tx.object(params.interfaceObjectId),
      tx.pure.id(params.listingId),
      tx.object(params.sellerAuthTokenId),
    ],
  });
}
