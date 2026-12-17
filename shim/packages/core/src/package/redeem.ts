import { Transaction } from '@mysten/sui/transactions';
import type { TransactionArgument, TransactionObjectArgument } from '@mysten/sui/transactions';
import { ValidationError } from '../errors.js';
import type { HummingbirdAsset } from '../types/hummingbirdAsset.js';
import { moveTarget } from './manifest.js';

export interface RedeemParams {
  packageId: string;
  globalRegistryId: string;
  ingress: HummingbirdAsset;
  egress: HummingbirdAsset;
  /** Gets what remains of the assets. */
  buyer: string;
  publicKey: Uint8Array;
}

export interface RedeemPairParams {
  packageId: string;
  globalRegistryId: string;
  interfacePairId: string;
  publicKey: Uint8Array;
}

/** What both halves of a reservation cover. */
export interface Overlap {
  startTime: bigint;
  expTime: bigint;
  bandwidth: bigint;
}

/** The reservation that an ingress and an egress asset can be redeemed for together. */
export function redeemableOverlap(ingress: HummingbirdAsset, egress: HummingbirdAsset): Overlap {
  // Interface ID 0 is valid (reservations starting or ending in this AS), so test for null.
  if (ingress.ifIngressId === null || egress.ifEgressId === null) {
    throw new ValidationError('The ingress asset must have an ingress interface and the egress asset an egress interface');
  }
  // A pair asset was sold only for its own pair of interfaces.
  if (ingress.ifEgressId !== null || egress.ifIngressId !== null) {
    throw new ValidationError("An interface-pair asset can't be combined with another asset. Redeem it on its own");
  }
  if (ingress.isdAsId !== egress.isdAsId || ingress.issuer !== egress.issuer) {
    throw new ValidationError('The ingress and egress asset must be from the same AS');
  }
  const startTime = ingress.startTime > egress.startTime ? ingress.startTime : egress.startTime;
  const expTime = ingress.expTime < egress.expTime ? ingress.expTime : egress.expTime;
  if (startTime >= expTime) throw new ValidationError('The ingress and egress asset must overlap in time');
  return { startTime, expTime, bandwidth: ingress.bandwidth < egress.bandwidth ? ingress.bandwidth : egress.bandwidth };
}

/**
 * Redeem the overlap of both assets. The contract only takes halves with the same interval and
 * bandwidth, but clients buy each half within its own limits, so they can differ. The buyer keeps
 * what is cut off.
 */
export function buildRedeem(params: RedeemParams): Transaction {
  const tx = new Transaction();
  const overlap = redeemableOverlap(params.ingress, params.egress);
  const ingress = cutTo(tx, params, params.ingress, overlap);
  const egress = cutTo(tx, params, params.egress, overlap);
  tx.moveCall({
    target: moveTarget(params.packageId, 'redeem'),
    arguments: [
      tx.object(params.globalRegistryId),
      ingress,
      egress,
      tx.pure.vector('u8', Array.from(params.publicKey)),
      tx.object.clock(),
    ],
  });
  return tx;
}

/** Returns the part of the asset that covers the overlap. */
function cutTo(
  tx: Transaction,
  { packageId, globalRegistryId, buyer }: RedeemParams,
  asset: HummingbirdAsset,
  { startTime, expTime, bandwidth }: Overlap,
): TransactionObjectArgument {
  // Each split returns a new asset and leaves the rest in the one it gets: the later part, or the
  // rest of the bandwidth.
  const split = (op: 'splitTime' | 'splitBandwidth', from: TransactionObjectArgument, at: TransactionArgument) => tx.moveCall({
    target: moveTarget(packageId, op),
    arguments: [tx.object(globalRegistryId), from, at],
  });
  let part: TransactionObjectArgument = tx.object(asset.id);
  const surplus: TransactionObjectArgument[] = [];
  if (asset.startTime < startTime) surplus.push(split('splitTime', part, tx.pure.u64(startTime)));
  // Here the part is the new asset. The rest stays in the original one, which the buyer owns already.
  if (asset.expTime > expTime) part = split('splitTime', part, tx.pure.u64(expTime));
  if (asset.bandwidth > bandwidth) surplus.push(split('splitBandwidth', part, tx.pure.u32(Number(asset.bandwidth - bandwidth))));
  if (surplus.length > 0) tx.transferObjects(surplus, buyer);
  return part;
}

export function buildRedeemPair(params: RedeemPairParams): Transaction {
  const tx = new Transaction();
  tx.moveCall({
    target: moveTarget(params.packageId, 'redeemPair'),
    arguments: [
      tx.object(params.globalRegistryId),
      tx.object(params.interfacePairId),
      tx.pure.vector('u8', Array.from(params.publicKey)),
      tx.object.clock(),
    ],
  });
  return tx;
}
