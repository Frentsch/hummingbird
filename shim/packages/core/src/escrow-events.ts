import { bcs } from '@mysten/sui/bcs';
import type { SuiGraphQLClient } from './sui-client.js';

/** A buyer put assets in escrow and asks the AS for a reservation. */
export interface RedeemRequestReceived {
  kind: 'received';
  requestObjectId: string;
  issuer: string;
  buyer: string;
  publicKey: Uint8Array;
  ingressId: number;
  egressId: number;
  bandwidth: number;
  startTime: bigint;
  expTime: bigint;
  /** Chain time from which the buyer can take the assets back unless the AS accepts before. */
  reclaimableAtMs: number;
  acceptWindowMs: number;
  /** How long the escrow stays locked once the AS accepted. */
  acceptLockMs: number;
}

export interface RedeemRequestAccepted { kind: 'accepted'; requestObjectId: string }
export interface RedeemRequestRejected { kind: 'rejected'; requestObjectId: string; error: string }
export interface RedeemRequestReclaimed { kind: 'reclaimed'; requestObjectId: string }
export interface ReservationDelivered {
  kind: 'delivered';
  requestObjectId: string;
  encryptedReservation: Uint8Array;
  resId: number;
  bwRounded: number;
  bwDataplaneEncoding: number;
}

export type EscrowEvent =
  | RedeemRequestReceived
  | RedeemRequestAccepted
  | RedeemRequestRejected
  | RedeemRequestReclaimed
  | ReservationDelivered;

// The layouts mirror the event structs in contracts/sources/hummingbird_asset.move.
const ReceivedBCS = bcs.struct('RedeemRequestReceived', {
  redeem_request_id: bcs.Address,
  issuer: bcs.Address,
  buyer: bcs.Address,
  public_key: bcs.byteVector(),
  ingress_id: bcs.u32(),
  egress_id: bcs.u32(),
  bandwidth: bcs.u32(),
  start_time: bcs.u64(),
  exp_time: bcs.u64(),
  reclaimable_at_ms: bcs.u64(),
  accept_window_ms: bcs.u64(),
  accept_lock_ms: bcs.u64(),
});
const AcceptedBCS = bcs.struct('RedeemRequestAccepted', {
  redeem_request_id: bcs.Address,
  reclaimable_at_ms: bcs.u64(),
});
const RejectedBCS = bcs.struct('RedeemRequestRejected', {
  redeem_request_id: bcs.Address,
  error: bcs.string(),
});
const ReclaimedBCS = bcs.struct('RedeemRequestReclaimed', { redeem_request_id: bcs.Address });
const DeliveredBCS = bcs.struct('ReservationDelivered', {
  isd_as_id: bcs.u64(),
  redeem_request_id: bcs.Address,
  public_key: bcs.byteVector(),
  encrypted_reservation: bcs.byteVector(),
  res_id: bcs.u64(),
  bw_rounded: bcs.u64(),
  bw_dataplane_encoding: bcs.u32(),
});

const DECODERS: Record<string, (bytes: Uint8Array) => EscrowEvent> = {
  RedeemRequestReceived: (bytes) => {
    const e = ReceivedBCS.parse(bytes);
    return {
      kind: 'received',
      requestObjectId: e.redeem_request_id,
      issuer: e.issuer,
      buyer: e.buyer,
      publicKey: e.public_key,
      ingressId: e.ingress_id,
      egressId: e.egress_id,
      bandwidth: e.bandwidth,
      startTime: BigInt(e.start_time),
      expTime: BigInt(e.exp_time),
      reclaimableAtMs: Number(e.reclaimable_at_ms),
      acceptWindowMs: Number(e.accept_window_ms),
      acceptLockMs: Number(e.accept_lock_ms),
    };
  },
  RedeemRequestAccepted: (bytes) =>
    ({ kind: 'accepted', requestObjectId: AcceptedBCS.parse(bytes).redeem_request_id }),
  RedeemRequestRejected: (bytes) => {
    const e = RejectedBCS.parse(bytes);
    return { kind: 'rejected', requestObjectId: e.redeem_request_id, error: e.error };
  },
  RedeemRequestReclaimed: (bytes) =>
    ({ kind: 'reclaimed', requestObjectId: ReclaimedBCS.parse(bytes).redeem_request_id }),
  ReservationDelivered: (bytes) => {
    const e = DeliveredBCS.parse(bytes);
    return {
      kind: 'delivered',
      requestObjectId: e.redeem_request_id,
      encryptedReservation: e.encrypted_reservation,
      resId: Number(e.res_id),
      bwRounded: Number(e.bw_rounded),
      bwDataplaneEncoding: e.bw_dataplane_encoding,
    };
  },
};

export function escrowEventType(packageId: string, name: string): string {
  return `${packageId}::hummingbird_asset::${name}`;
}

/** Decode an event of the redemption escrow; undefined for any other event. */
export function decodeEscrowEvent(
  packageId: string,
  eventType: string | undefined,
  bytes: Uint8Array | undefined,
): EscrowEvent | undefined {
  const prefix = escrowEventType(packageId, '');
  if (!eventType?.startsWith(prefix) || !bytes) return undefined;
  const decode = DECODERS[eventType.slice(prefix.length)];
  if (!decode) return undefined;
  try {
    return decode(bytes);
  } catch (err) {
    console.error(`Cannot decode ${eventType}:`, err);
    return undefined;
  }
}

/**
 * Look up how a redeem request ended in the indexed event history, newest events first.
 * Only needed if the live event stream missed it. Undefined if none is found.
 */
export async function findRedemptionOutcome(
  client: SuiGraphQLClient,
  packageId: string,
  requestObjectId: string,
): Promise<EscrowEvent | undefined> {
  for (const name of ['ReservationDelivered', 'RedeemRequestRejected', 'RedeemRequestReclaimed']) {
    const { events } = await client.listEvents({
      filter: { eventType: escrowEventType(packageId, name) },
      order: 'descending',
      limit: 50,
    });
    for (const e of events) {
      const event = decodeEscrowEvent(packageId, e.eventType, e.bcs);
      if (event?.requestObjectId === requestObjectId) return event;
    }
  }
  return undefined;
}

/** Redeem requests matching the filter that are still in escrow. */
export async function listOpenRedeemRequests(
  client: SuiGraphQLClient,
  packageId: string,
  filter: (request: RedeemRequestReceived) => boolean,
): Promise<RedeemRequestReceived[]> {
  const requests: RedeemRequestReceived[] = [];
  let after: string | null = null;
  for (;;) {
    const page = await client.listEvents({
      filter: { eventType: escrowEventType(packageId, 'RedeemRequestReceived') },
      after,
      limit: 50,
    });
    for (const e of page.events) {
      const event = decodeEscrowEvent(packageId, e.eventType, e.bcs);
      if (event?.kind === 'received' && filter(event)) requests.push(event);
    }
    if (!page.hasNextPage || !page.endCursor) break;
    after = page.endCursor;
  }
  const open: RedeemRequestReceived[] = [];
  for (let i = 0; i < requests.length; i += 50) {
    const batch = requests.slice(i, i + 50);
    const { objects } = await client.getObjects({ objectIds: batch.map(r => r.requestObjectId) });
    // A request that ended no longer exists, which is reported as an Error entry.
    batch.forEach((r, j) => { if (!(objects[j] instanceof Error)) open.push(r); });
  }
  return open;
}
