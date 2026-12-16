import {
  insertReservation,
  listOpenRedeemRequests,
  openSealed,
  RedemptionRejectedError,
  RedemptionTimeoutError,
  resumeRedemption,
  typePackageId,
} from '@sui-shim/core';
import type { OpenRedeemRequest } from '@sui-shim/core';
import type { AppState } from './state.js';

const LOOKUP_ATTEMPTS = 10;
const LOOKUP_RETRY_MS = 1_000;

/**
 * Finish the redemptions that an earlier run of this shim left in escrow. Returns once they are
 * known; the reservations or assets arrive in the background.
 */
export async function recoverRedemptions(state: AppState): Promise<void> {
  const requests = await findOwnRequests(state);
  for (const request of requests) void recover(state, request);
}

async function findOwnRequests(state: AppState): Promise<OpenRedeemRequest[]> {
  const buyer = state.clientSigner.toSuiAddress();
  const startedAt = Date.now();
  let requests: OpenRedeemRequest[] = [];
  for (let attempt = 1; attempt <= LOOKUP_ATTEMPTS; attempt++) {
    try {
      const result = await listOpenRedeemRequests(state.client, typePackageId(state.config), r => r.buyer === buyer);
      requests = result.requests;
      // The indexer trails the chain. Once it has passed our start, it knows every request
      // that the earlier run opened.
      if (result.asOfMs >= startedAt) return requests;
    } catch (err) {
      console.warn(`[Recovery] Looking up redeem requests failed (attempt ${attempt} of ${LOOKUP_ATTEMPTS}):`, err);
    }
    await new Promise((resolve) => setTimeout(resolve, LOOKUP_RETRY_MS));
  }
  console.warn('[Recovery] No current list of redeem requests. Check `sui-shim call redeem-requests` for assets left in escrow');
  return requests;
}

async function recover(state: AppState, request: OpenRedeemRequest): Promise<void> {
  const id = request.requestObjectId;
  console.log(`[Recovery] ${id}: left in escrow by an earlier run`);
  try {
    const delivery = await resumeRedemption({
      client: state.client,
      listener: state.deliveryListener,
      signer: state.clientSigner,
      packageId: state.config.sui.packageId,
      typePackageId: typePackageId(state.config),
      timeoutMs: state.config.client.timeoutSecs * 1000,
      request,
    });
    insertReservation(state.db, {
      requestId: id,
      resId: delivery.resId,
      ia: request.ia,
      ingressId: request.ingressId,
      egressId: request.egressId,
      bw: delivery.bwRounded,
      startsAt: request.startTime,
      stopsAt: request.expTime,
      bwEncoding: delivery.bwDataplaneEncoding,
      ak: new Uint8Array(await openSealed(state.authKeypair, delivery.encryptedReservation)),
    });
    console.log(`[Recovery] ${id}: stored reservation ${delivery.resId}`);
  } catch (err) {
    if (err instanceof RedemptionTimeoutError || err instanceof RedemptionRejectedError) {
      console.log(`[Recovery] ${id}: ${err.message}`);
    } else {
      console.error(`[Recovery] ${id}: failed:`, err);
    }
  }
}
