import type { Keypair } from '@mysten/sui/cryptography';
import { Transaction } from '@mysten/sui/transactions';
import { hasReservation, insertReservation } from './db/reservations.js';
import type { SqliteDb } from './db/reservations.js';
import { executeTransaction } from './execute.js';
import { getObjectType, listAllOwnedObjects } from './helpers.js';
import { deriveEncryptionKeypair, openSealed } from './keystore/index.js';
import { moveTarget } from './package/manifest.js';
import type { SuiGraphQLClient } from './sui-client.js';

// Room for this machine's clock being ahead of the chain's.
const EXPIRY_GRACE_MS = 60_000;
// Keeps a cleanup transaction well below Sui's limits on inputs and commands.
const MAX_DELETIONS_PER_TX = 100;

export interface ReservationSyncParams {
  client: SuiGraphQLClient;
  db: SqliteDb;
  packageId: string;
  typePackageId: string;
  /** The buyer wallet, which owns the reservations. */
  signer: Keypair;
}

interface OnChainReservation {
  objectId: string;
  requestId: string;
  expTime: bigint;
  json: Record<string, unknown>;
}

async function listReservations({ client, typePackageId, signer }: ReservationSyncParams): Promise<OnChainReservation[]> {
  const type = getObjectType(typePackageId, 'hummingbird_asset', 'Reservation');
  const objects = await listAllOwnedObjects(client, signer.toSuiAddress(), type);
  return objects.flatMap(({ objectId, json }) => json
    ? [{ objectId, requestId: json['redeem_request_id'] as string, expTime: BigInt(json['exp_time'] as string), json }]
    : []);
}

/**
 * Store the wallet's on-chain reservations that the database doesn't have, for example because
 * this shim wasn't running when they were delivered, or because the database was lost.
 * `unreadable` lists the ones that were not encrypted for the wallet's key.
 */
export async function syncReservations(
  params: ReservationSyncParams,
): Promise<{ stored: number; unreadable: string[] }> {
  const authKeypair = await deriveEncryptionKeypair(params.signer);
  let stored = 0;
  const unreadable: string[] = [];
  for (const { objectId, requestId, expTime, json } of await listReservations(params)) {
    if (hasReservation(params.db, requestId)) continue;
    let ak: Uint8Array<ArrayBuffer>;
    try {
      const sealed = new Uint8Array(Buffer.from(json['encrypted_reservation'] as string, 'base64'));
      ak = new Uint8Array(await openSealed(authKeypair, sealed));
    } catch {
      unreadable.push(objectId);
      continue;
    }
    insertReservation(params.db, {
      requestId,
      resId: Number(json['res_id']),
      ia: BigInt(json['isd_as_id'] as string),
      ingressId: Number(json['ingress_id']),
      egressId: Number(json['egress_id']),
      bw: Number(json['bw_rounded']),
      startsAt: BigInt(json['start_time'] as string),
      stopsAt: expTime,
      bwEncoding: Number(json['bw_dataplane_encoding']),
      ak,
    });
    stored++;
  }
  return { stored, unreadable };
}

/**
 * Delete the wallet's expired on-chain reservations, which refunds their storage fee. The
 * database keeps them, and one that it doesn't have is never deleted. Returns how many were.
 */
export async function deleteExpiredReservations(params: ReservationSyncParams): Promise<number> {
  const expiredBefore = BigInt(Math.floor((Date.now() - EXPIRY_GRACE_MS) / 1000));
  const expired = (await listReservations(params))
    .filter(r => r.expTime < expiredBefore && hasReservation(params.db, r.requestId));
  for (let i = 0; i < expired.length; i += MAX_DELETIONS_PER_TX) {
    const tx = new Transaction();
    for (const { objectId } of expired.slice(i, i + MAX_DELETIONS_PER_TX)) {
      tx.moveCall({ target: moveTarget(params.packageId, 'destroyReservation'), arguments: [tx.object(objectId)] });
    }
    await executeTransaction(params.client, params.signer, tx, { attempts: 1 });
  }
  return expired.length;
}
