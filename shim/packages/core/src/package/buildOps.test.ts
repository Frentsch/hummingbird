import { describe, it, expect } from 'vitest';
import { Transaction } from '@mysten/sui/transactions';
import { buildRegisterSeller } from './registerSeller.js';
import { buildCreateInterface } from './createInterface.js';
import { buildCreateListing } from './createListing.js';
import { buildBuyAndTake } from './buyAndTake.js';
import { buildRedeem, buildRedeemPair } from './redeem.js';
import { buildAcceptRedemption, buildReclaimAssets, buildRejectRedemption } from './escrow.js';
import { buildAcceptAndDeliver, buildDeliverReservation } from './deliverReservation.js';
import { buildDelistAndDestroy, buildDelistAndTake } from './delistAndTake.js';

const FAKE_OBJ = '0x' + '1'.repeat(64);
const FAKE_PKG = '0x' + 'a'.repeat(64);
const REGISTRY = '0x' + '9'.repeat(64);
const COIN_TYPE = '0x2::sui::SUI';

/** The Move functions a transaction calls, and whether their first argument is the GlobalRegistry. */
function calls(tx: Transaction): [string, boolean][] {
  const { commands, inputs } = tx.getData();
  return commands.flatMap(({ MoveCall: call }) => {
    if (!call || call.package !== FAKE_PKG) return [];
    const first = call.arguments[0];
    const input = first?.$kind === 'Input' ? inputs[first.Input] : undefined;
    return [[call.function, input?.UnresolvedObject?.objectId === REGISTRY]];
  });
}

describe('transaction builders', () => {
  it('pass the GlobalRegistry to the functions that check the contract version', () => {
    const p = { packageId: FAKE_PKG, globalRegistryId: REGISTRY };
    const listing = { ...p, interfaceObjectId: FAKE_OBJ, listingId: FAKE_OBJ, coinType: COIN_TYPE };
    const delist = { ...listing, sellerAuthTokenId: FAKE_OBJ };
    const publicKey = new Uint8Array([1]);
    expect(calls(buildCreateInterface({ ...p, asRegistryId: FAKE_OBJ, asAuthCapId: FAKE_OBJ, interfaceId: 1 }))).toEqual([['create_interface', true]]);
    expect(calls(buildBuyAndTake({ ...listing, startTime: 1n, expTime: 2n, bandwidth: 1, maxPrice: 1n, buyer: FAKE_OBJ }))).toEqual([['buy', true]]);
    expect(calls(buildRedeem({ ...p, ingressAssetId: FAKE_OBJ, egressAssetId: FAKE_OBJ, publicKey }))).toEqual([['redeem', true]]);
    expect(calls(buildRedeemPair({ ...p, interfacePairId: FAKE_OBJ, publicKey }))).toEqual([['redeem_pair', true]]);
    expect(calls(buildDelistAndTake({ ...delist, owner: FAKE_OBJ }))).toEqual([['delist', true]]);
    expect(calls(buildDelistAndDestroy(delist))).toEqual([['delist', true], ['destroy', false]]);
  });

  it('buildRegisterSeller returns a Transaction', () => {
    const tx = buildRegisterSeller({ packageId: FAKE_PKG, paymentAddress: '0x' + 'a'.repeat(64) });
    expect(tx).toBeInstanceOf(Transaction);
  });

  it('buildCreateInterface returns a Transaction with coin type arg', () => {
    const tx = buildCreateInterface({
      packageId: FAKE_PKG,
      globalRegistryId: REGISTRY,
      asRegistryId: FAKE_OBJ,
      asAuthCapId: FAKE_OBJ,
      interfaceId: 1,
    });
    expect(tx).toBeInstanceOf(Transaction);
  });

  it('buildCreateListing returns a Transaction', () => {
    const tx = buildCreateListing(undefined, {
      packageId: FAKE_PKG,
      globalRegistryId: REGISTRY,
      interfaceObjectId: FAKE_OBJ,
      asAuthCapId: FAKE_OBJ,
      sellerAuthTokenId: FAKE_OBJ,
      isdAsId: 1n,
      ingressId: 1,
      egressId: undefined,
      bandwidth: 1000,
      startTime: 1000n,
      expTime: 2000n,
      routerOnly: false,
      timeGranularity: 100n,
      timeMinDuration: 100n,
      timeMaxDuration: 1000n,
      minBandwidth: 100,
      maxBandwidth: 1000,
      price: 10n,
      issuer: '0x0000000000000000000000000000000000000000000000000000000000000001',
      coinType: COIN_TYPE,
    });
    expect(tx).toBeInstanceOf(Transaction);
  });

  it('buildBuyAndTake returns a Transaction', () => {
    const tx = buildBuyAndTake({
      packageId: FAKE_PKG,
      globalRegistryId: REGISTRY,
      interfaceObjectId: FAKE_OBJ,
      listingId: FAKE_OBJ,
      startTime: 1000n,
      expTime: 2000n,
      bandwidth: 500,
      maxPrice: 100000n,
      coinType: COIN_TYPE,
      buyer: FAKE_OBJ,
    });
    // listingId is passed as tx.pure.id() — enforced in the wrapper source.
    expect(tx).toBeInstanceOf(Transaction);
  });

  it('buildRedeem returns a Transaction', () => {
    const tx = buildRedeem({
      packageId: FAKE_PKG,
      globalRegistryId: REGISTRY,
      ingressAssetId: FAKE_OBJ,
      egressAssetId: FAKE_OBJ,
      publicKey: new Uint8Array([1, 2, 3]),
    });
    expect(tx).toBeInstanceOf(Transaction);
  });

  it('buildDeliverReservation returns a Transaction', () => {
    const tx = buildDeliverReservation({
      packageId: FAKE_PKG,
      redeemRequestId: FAKE_OBJ,
      encryptedReservation: new Uint8Array([4, 5, 6]),
      resId: 1n,
      bwRounded: 100n,
      bwDataplaneEncoding: 0,
    });
    expect(tx).toBeInstanceOf(Transaction);
  });

  it('escrow builders call their Move function on the redeem request', () => {
    const params = { packageId: FAKE_PKG, redeemRequestId: FAKE_OBJ };
    const called = (tx: Transaction) => tx.getData().commands.map(c => c.MoveCall?.function);
    expect(called(buildAcceptRedemption(params))).toEqual(['accept_redemption']);
    const delivery = { ...params, encryptedReservation: new Uint8Array([1]), resId: 1n, bwRounded: 1n, bwDataplaneEncoding: 0 };
    expect(called(buildDeliverReservation(delivery))).toEqual(['deliver_reservation']);
    expect(called(buildAcceptAndDeliver(delivery))).toEqual(['accept_redemption', 'deliver_reservation']);
    expect(called(buildReclaimAssets(params))).toEqual(['reclaim_assets']);
    expect(called(buildRejectRedemption({ ...params, error: 'no capacity' }))).toEqual(['reject_redemption']);
  });

  it('buildDelistAndTake returns a Transaction', () => {
    const tx = buildDelistAndTake({
      packageId: FAKE_PKG,
      globalRegistryId: REGISTRY,
      owner: FAKE_OBJ,
      interfaceObjectId: FAKE_OBJ,
      listingId: FAKE_OBJ,
      sellerAuthTokenId: FAKE_OBJ,
      coinType: COIN_TYPE,
    });
    // listingId is passed as tx.pure.id() — enforced in the wrapper source.
    expect(tx).toBeInstanceOf(Transaction);
  });
});

/**
 * Dry-run test — requires testnet access. Skipped in offline environments.
 * Run manually with: TESTNET_DRY_RUN=1 pnpm test
 */
describe.skipIf(!process.env['TESTNET_DRY_RUN'])('dry-run against testnet', () => {
  it('registerSeller dry-run fails on a non-existent package', async () => {
    const { createSuiClient } = await import('../sui-client.js');
    const { Ed25519Keypair } = await import('@mysten/sui/keypairs/ed25519');
    const { dryRunTransaction } = await import('../execute.js');

    const client = createSuiClient('testnet');
    const signer = new Ed25519Keypair();
    const tx = buildRegisterSeller({
      packageId: FAKE_PKG,  // will fail on-chain, but dry-run still validates structure
      paymentAddress: signer.toSuiAddress(),
    });
    // Dry-run against a non-existent object will fail; that's expected and typed.
    const { SuiTransactionError } = await import('../errors.js');
    await expect(dryRunTransaction(client, signer, tx)).rejects.toBeInstanceOf(SuiTransactionError);
  });
});
