import { describe, it, expect, vi, beforeEach } from 'vitest';
import { bcs } from '@mysten/sui/bcs';
import { Transaction } from '@mysten/sui/transactions';
import type { DeliveryListener } from './delivery-listener.js';
import type { EscrowEvent, RedeemRequestReceived } from './escrow-events.js';
import { decodeEscrowEvent } from './escrow-events.js';
import { RedemptionRejectedError, RedemptionTimeoutError } from './errors.js';

const { executeTransaction, findRedemptionOutcome } = vi.hoisted(() => ({
  executeTransaction: vi.fn(),
  findRedemptionOutcome: vi.fn(),
}));
vi.mock('./execute.js', () => ({ executeTransaction }));
vi.mock('./escrow-events.js', async (original) => ({
  ...(await original<typeof import('./escrow-events.js')>()),
  findRedemptionOutcome,
}));
const { redeemFromAs, resumeRedemption } = await import('./redeem-flow.js');

const PKG = '0x' + 'a'.repeat(64);
/** After an upgrade: called instead of PKG, but not part of any type. */
const CURRENT_PKG = '0x' + 'b'.repeat(64);
const ID = '0x' + '1'.repeat(64);
const WALLET = '0x' + '2'.repeat(64);

const receivedBytes = bcs.struct('E', {
  id: bcs.Address, issuer: bcs.Address, buyer: bcs.Address, key: bcs.byteVector(),
  ingress: bcs.u32(), egress: bcs.u32(), bandwidth: bcs.u32(), start: bcs.u64(), exp: bcs.u64(),
  reclaimableAt: bcs.u64(), window: bcs.u64(), lock: bcs.u64(),
}).serialize({
  id: ID, issuer: WALLET, buyer: WALLET, key: new Uint8Array([1, 2]), ingress: 0, egress: 2,
  bandwidth: 100, start: 10n, exp: 20n, reclaimableAt: 5_000n, window: 40n, lock: 80n,
}).toBytes();
const receivedType = `${PKG}::hummingbird_asset::RedeemRequestReceived`;

const delivered: EscrowEvent = {
  kind: 'delivered', requestObjectId: ID, encryptedReservation: new Uint8Array([9]),
  resId: 7, bwRounded: 100, bwDataplaneEncoding: 3,
};

/** Replays the given events and records how long the flow waited for each of them. */
function replay(events: (EscrowEvent | undefined)[]) {
  const waits: number[] = [];
  const listener = {
    open: () => ({
      ready: Promise.resolve(),
      next: async (_id: string, ms: number) => { waits.push(ms); return events.shift(); },
      close: () => {},
    }),
  } as unknown as DeliveryListener;
  return { listener, waits };
}

function run(events: (EscrowEvent | undefined)[], timeoutMs = 1_000) {
  const { listener, waits } = replay(events);
  const result = redeemFromAs({
    client: {} as never, listener, signer: {} as never, packageId: CURRENT_PKG, typePackageId: PKG, tx: new Transaction(), timeoutMs,
  });
  return { result, waits };
}

beforeEach(() => {
  executeTransaction.mockReset().mockResolvedValueOnce({ digest: 'd', events: [{ eventType: receivedType, bcs: receivedBytes }] });
  findRedemptionOutcome.mockReset().mockResolvedValue(undefined);
});

describe('decodeEscrowEvent', () => {
  it('decodes a request and ignores other events', () => {
    const event = decodeEscrowEvent(PKG, receivedType, receivedBytes) as RedeemRequestReceived;
    expect(event).toMatchObject({ kind: 'received', requestObjectId: ID, ingressId: 0, egressId: 2, expTime: 20n, acceptLockMs: 80 });
    expect([...event.publicKey]).toEqual([1, 2]);
    expect(decodeEscrowEvent(PKG, '0x2::coin::Foo', receivedBytes)).toBeUndefined();
    expect(decodeEscrowEvent(PKG, `${PKG}::hummingbird_asset::Other`, receivedBytes)).toBeUndefined();
  });
});

describe('redeemFromAs', () => {
  it('returns the delivery and waits for the lock once accepted', async () => {
    const { result, waits } = run([{ kind: 'accepted', requestObjectId: ID, reclaimableAtMs: 0 }, delivered]);
    await expect(result).resolves.toEqual(delivered);
    expect(waits).toEqual([40, 80]);
    expect(executeTransaction).toHaveBeenCalledTimes(1);
  });

  it('reports the error of the AS', async () => {
    const { result } = run([{ kind: 'rejected', requestObjectId: ID, error: 'no capacity' }]);
    await expect(result).rejects.toThrow(new RedemptionRejectedError('no capacity'));
  });

  it('reclaims the assets if the AS does not answer', async () => {
    executeTransaction.mockResolvedValueOnce({});
    const { result } = run([undefined]);
    await expect(result).rejects.toThrow(/assets were returned/);
    expect(executeTransaction).toHaveBeenCalledTimes(2);
  });

  it('returns the reservation if the reclaim lost against a delivery the stream missed', async () => {
    executeTransaction.mockRejectedValueOnce(new Error('object deleted'));
    findRedemptionOutcome.mockResolvedValueOnce(delivered);
    await expect(run([undefined]).result).resolves.toEqual(delivered);
  });

  it('keeps waiting if the reclaim fails because the AS accepted at the last moment', async () => {
    executeTransaction.mockRejectedValueOnce(new Error('ENotReclaimable'));
    const { result, waits } = run([undefined, { kind: 'accepted', requestObjectId: ID, reclaimableAtMs: 0 }, delivered]);
    await expect(result).resolves.toEqual(delivered);
    expect(waits).toEqual([40, 1_000, 80]);
  });

  it('names the redeem request if the assets cannot be reclaimed', async () => {
    executeTransaction.mockRejectedValue(new Error('network down'));
    const { result } = run([], 0);
    await expect(result).rejects.toThrow(RedemptionTimeoutError);
    await expect(result).rejects.toThrow(ID);
  });
});

describe('resumeRedemption', () => {
  const resume = (events: (EscrowEvent | undefined)[], reclaimableInMs: number) => {
    executeTransaction.mockReset();
    const { listener, waits } = replay(events);
    const result = resumeRedemption({
      client: {} as never, listener, signer: {} as never, packageId: CURRENT_PKG, typePackageId: PKG, timeoutMs: 1_000,
      request: {
        requestObjectId: ID, issuer: WALLET, buyer: WALLET, ia: 1n, ingressId: 0, egressId: 2, bandwidth: 100,
        startTime: 10n, expTime: 20n, accepted: false, reclaimableAtMs: Date.now() + reclaimableInMs,
      },
    });
    return { result, waits };
  };

  it('reclaims right away if the AS ran out of time', async () => {
    const { result, waits } = resume([undefined], -5_000);
    await expect(result).rejects.toThrow(/assets were returned/);
    expect(waits).toEqual([0]);
    expect(executeTransaction).toHaveBeenCalledTimes(1);
  });

  it('waits for the delivery while the AS still has time', async () => {
    const { result, waits } = resume([delivered], 5_000);
    await expect(result).resolves.toEqual(delivered);
    expect(waits[0]).toBeGreaterThan(4_000);
    expect(executeTransaction).not.toHaveBeenCalled();
  });
});
