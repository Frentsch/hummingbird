import { describe, it, expect, vi, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import type { Transaction } from '@mysten/sui/transactions';
import { openDB } from './db/database.js';
import { ensureReservationSchema, queryReservations } from './db/reservations.js';
import { deriveEncryptionKeypair, sealToPublicKey } from './keystore/index.js';
import type { SuiGraphQLClient } from './sui-client.js';

const { executeTransaction } = vi.hoisted(() => ({ executeTransaction: vi.fn() }));
vi.mock('./execute.js', () => ({ executeTransaction }));
const { syncReservations, deleteExpiredReservations } = await import('./reservation-sync.js');

const PKG = '0x' + 'a'.repeat(64);
/** After an upgrade: called instead of PKG, but not part of any type. */
const CURRENT_PKG = '0x' + 'b'.repeat(64);
const wallet = new Ed25519Keypair();
const key = await deriveEncryptionKeypair(wallet);
const otherKey = await deriveEncryptionKeypair(new Ed25519Keypair());
const id = (n: number) => '0x' + String(n).padStart(64, '0');
const inAnHour = Math.floor(Date.now() / 1000) + 3600;
const anHourAgo = inAnHour - 7200;

async function onChain(n: number, expTime: number, publicKey = key.publicKey) {
  const sealed = await sealToPublicKey(publicKey, new Uint8Array([n, 2, 3]));
  return {
    objectId: id(n),
    json: {
      redeem_request_id: id(100 + n), isd_as_id: '561850441793809', ingress_id: 0, egress_id: 2,
      start_time: '10', exp_time: String(expTime), res_id: String(n), bw_rounded: '100', bw_dataplane_encoding: 5,
      encrypted_reservation: Buffer.from(sealed).toString('base64'),
    },
  };
}

function setup(objects: unknown[]) {
  const client = { listOwnedObjects: async ({ type }: { type: string }) => ({ objects: type.startsWith(`${PKG}::`) ? objects : [], hasNextPage: false, cursor: null }) } as unknown as SuiGraphQLClient;
  return { client, db: openDB(':memory:'), packageId: CURRENT_PKG, typePackageId: PKG, signer: wallet };
}

const deletedIds = () => executeTransaction.mock.calls.map(([, , tx]) =>
  (tx as Transaction).getData().inputs.map(i => i.UnresolvedObject?.objectId));

beforeEach(() => { executeTransaction.mockReset().mockResolvedValue({}); });

describe('syncReservations', () => {
  it('stores a missing reservation once, with its decrypted key', async () => {
    const params = setup([await onChain(1, inAnHour)]);
    expect(await syncReservations(params)).toEqual({ stored: 1, unreadable: [] });
    expect(await syncReservations(params)).toEqual({ stored: 0, unreadable: [] });
    expect(queryReservations(params.db, {})).toEqual([{
      key: 1, requestId: id(101), resId: 1, ia: 561850441793809n, ingressId: 0, egressId: 2, bw: 100,
      startsAt: 10n, stopsAt: BigInt(inAnHour), bwEncoding: 5, ak: new Uint8Array([1, 2, 3]),
    }]);
  });

  it('reports reservations made for another key', async () => {
    const params = setup([await onChain(1, inAnHour, otherKey.publicKey), await onChain(2, inAnHour)]);
    expect(await syncReservations(params)).toEqual({ stored: 1, unreadable: [id(1)] });
  });
});

describe('deleteExpiredReservations', () => {
  it('deletes only expired reservations that the database has, and keeps them there', async () => {
    const params = setup([
      await onChain(1, anHourAgo), await onChain(2, inAnHour), await onChain(3, anHourAgo, otherKey.publicKey),
    ]);
    expect(await deleteExpiredReservations(params)).toBe(0); // nothing is stored yet
    await syncReservations(params);
    expect(await deleteExpiredReservations(params)).toBe(1);
    expect(deletedIds()).toEqual([[id(1)]]);
    expect(queryReservations(params.db, {}).map(r => r.resId)).toEqual([1, 2]);
  });

  it('splits many deletions over several transactions', async () => {
    const params = setup(await Promise.all(Array.from({ length: 150 }, (_, n) => onChain(n, anHourAgo))));
    await syncReservations(params);
    expect(await deleteExpiredReservations(params)).toBe(150);
    expect(deletedIds().map(ids => ids.length)).toEqual([100, 50]);
  });
});

describe('reservation schema', () => {
  it('upgrades a database without request_id and keeps its rows', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE reservations (key INTEGER PRIMARY KEY AUTOINCREMENT, res_id INTEGER NOT NULL, ia INTEGER NOT NULL,
      ingress_id INTEGER NOT NULL, egress_id INTEGER NOT NULL, bw INTEGER NOT NULL, starts_at INTEGER NOT NULL,
      stops_at INTEGER NOT NULL, ak BLOB NOT NULL, bw_encoding INTEGER NOT NULL DEFAULT 0);
      INSERT INTO reservations (res_id, ia, ingress_id, egress_id, bw, starts_at, stops_at, ak) VALUES (7,1,1,2,100,10,20,x'01'), (8,1,1,2,100,10,20,x'02')`);
    ensureReservationSchema(db);
    expect(queryReservations(db, {}).map(r => [r.resId, r.requestId])).toEqual([[7, null], [8, null]]);
  });
});
