import type { ServiceImpl } from '@connectrpc/connect';
import { Timestamp } from '@bufbuild/protobuf';
import type { Transaction } from '@mysten/sui/transactions';
import type { RedemptionService as IRedemptionService } from '../gen/hummingbird/v1/redemption_connect.js';
import { RedeemAssetFromASRequest } from '../gen/hummingbird/v1/redemption_pb.js';
import type { RedeemAssetFromASResponse } from '../gen/hummingbird/v1/redemption_pb.js';
import {
  buildAcceptRedemption,
  buildDeliverReservation,
  buildRejectRedemption,
  executeTransaction,
  sealToPublicKey,
} from '@sui-shim/core';
import type { ExecuteOptions, RedeemRequestReceived, TxResult } from '@sui-shim/core';
import type { AppState, PendingRedemption } from '../../state.js';

// The RedemptionService.RedeemASAsset bidi stream:
//   client sends RedeemAssetFromASResponse (reservation answers from the AS)
//   server sends RedeemAssetFromASRequest (redemption requests pushed from chain events)
//
// A request goes through these steps:
//   1. The event listener reports it (handleRedeemRequest).
//   2. The shim accepts it on chain, which keeps the buyer from reclaiming the assets.
//   3. Only then the AS is asked for a reservation, so it never allocates one for assets
//      that the buyer already took back.
//   4. The answer goes on chain, as a delivery or a rejection.
//
// Only one AS is ever connected at a time, so a single slot (rather than a keyed map) is
// enough to track the active session's push function.
let activeSession: ((req: RedeemAssetFromASRequest) => void) | null = null;

// No delivery is sent this close to the end of the lock. One that arrives after the buyer
// reclaimed the assets aborts, but its content is public, so the buyer would have the key too.
const DELIVERY_MARGIN_MS = 3_000;
const MAX_ERROR_LENGTH = 256;

/** The correlator the AS sees: the low 8 bytes of the request's object ID. */
function requestIdOf(requestObjectId: string): bigint {
  return BigInt('0x' + requestObjectId.replace(/^0x/, '').slice(-16));
}

export function handleRedeemRequest(state: AppState, event: RedeemRequestReceived): void {
  const requestId = requestIdOf(event.requestObjectId);
  if (state.pendingRedemptions.has(requestId)) return;
  const pending: PendingRedemption = {
    requestObjectId: event.requestObjectId,
    publicKey: event.publicKey,
    acceptLockMs: event.acceptLockMs,
    status: 'new',
    deliverBefore: 0,
    req: new RedeemAssetFromASRequest({
      ingressId: event.ingressId,
      egressId: event.egressId,
      bandwidth: event.bandwidth,
      startsAt: new Timestamp({ seconds: event.startTime }),
      stopsAt: new Timestamp({ seconds: event.expTime }),
      requestId,
    }),
  };
  state.pendingRedemptions.set(requestId, pending);
  // If no AS connects in time, the request can't be accepted any more and the buyer reclaims it.
  setTimeout(() => {
    if (pending.status === 'new') state.pendingRedemptions.delete(requestId);
  }, event.acceptWindowMs);
  void acceptAndAsk(state, pending);
}

async function acceptAndAsk(state: AppState, pending: PendingRedemption): Promise<void> {
  if (!activeSession || pending.status !== 'new') return;
  const requestId = pending.req.requestId;
  pending.status = 'accepting';
  try {
    const result = await executeAsTx(state, buildAcceptRedemption(escrowParams(state, pending)));
    // The lock starts when the transaction executes, so counting from before it was sent is
    // safe and doesn't depend on this clock agreeing with the chain's.
    pending.acceptDigest = result.digest;
    pending.deliverBefore = result.submittedAt + pending.acceptLockMs - DELIVERY_MARGIN_MS;
  } catch (err) {
    console.error(`[Redemption] ${pending.requestObjectId}: not accepted, the buyer can reclaim the assets:`, err);
    state.pendingRedemptions.delete(requestId);
    return;
  }
  pending.status = 'asked';
  setTimeout(() => {
    // Nothing was delivered and a late answer is ignored, so the buyer can have the assets back.
    if (state.pendingRedemptions.delete(requestId)) void reject(state, pending, 'The AS did not answer in time');
  }, Math.max(0, pending.deliverBefore - performance.now()));
  activeSession?.(pending.req);
}

async function handleResponse(state: AppState, res: RedeemAssetFromASResponse): Promise<void> {
  const pending = state.pendingRedemptions.get(res.requestId);
  if (!pending || pending.status !== 'asked') {
    // TODO tell the AS to release this reservation once its protocol has a message for it
    if (res.result.case === 'resInfo') {
      console.warn(`[Redemption] Answer for request ${res.requestId} came too late, reservation ${res.result.value.reservationId} stays allocated at the AS`);
    }
    return;
  }
  state.pendingRedemptions.delete(res.requestId);

  if (res.result.case !== 'resInfo') {
    await reject(state, pending, res.result.value || 'The AS sent an empty answer');
    return;
  }
  const resInfo = res.result.value;
  try {
    const encryptedReservation = await sealToPublicKey(pending.publicKey, resInfo.authenticationKey);
    await executeAsTx(state, buildDeliverReservation({
      ...escrowParams(state, pending),
      encryptedReservation,
      resId: BigInt(resInfo.reservationId),
      bwRounded: BigInt(resInfo.bandwithRounded),
      bwDataplaneEncoding: resInfo.bwDataplaneEncoding,
    }), { submitBefore: pending.deliverBefore, dependsOn: pending.acceptDigest });
    console.log(`[Redemption] ${pending.requestObjectId}: delivered reservation ${resInfo.reservationId}`);
  } catch (err) {
    console.error(`[Redemption] ${pending.requestObjectId}: reservation ${resInfo.reservationId} was not delivered, but stays allocated at the AS:`, err);
  }
}

async function reject(state: AppState, pending: PendingRedemption, error: string): Promise<void> {
  console.warn(`[Redemption] ${pending.requestObjectId}: rejecting: ${error}`);
  try {
    await executeAsTx(state, buildRejectRedemption({ ...escrowParams(state, pending), error: error.slice(0, MAX_ERROR_LENGTH) }),
      { dependsOn: pending.acceptDigest });
  } catch (err) {
    console.error(`[Redemption] ${pending.requestObjectId}: not rejected, the buyer can reclaim the assets:`, err);
  }
}

function escrowParams(state: AppState, pending: PendingRedemption) {
  return { packageId: state.config.sui.packageId, redeemRequestId: pending.requestObjectId };
}

// Uses gRPC because the GraphQL indexer may not know the request yet, and waiting for it would
// use up much of the escrow's time limits. One attempt: a failed delivery must not be repeated.
// Parallel, because the time limits of all open requests run at once; these transactions use
// nothing but the shared escrow.
function executeAsTx(state: AppState, tx: Transaction, options: ExecuteOptions = {}): Promise<TxResult> {
  return executeTransaction(state.grpcClient, state.asSigner, tx, { ...options, attempts: 1, parallel: true, waitUntilVisible: false });
}

export function createRedemptionServiceImpl(state: AppState): Partial<ServiceImpl<typeof IRedemptionService>> {
  return { async *redeemASAsset(stream, _ctx) {
    // Register this AS session so that requests can be pushed to it.
    const sessionQueue: RedeemAssetFromASRequest[] = [];
    let wake: (() => void) | undefined;
    const enqueue = (req: RedeemAssetFromASRequest) => {
      sessionQueue.push(req);
      wake?.();
    };
    const onAbort = () => wake?.();
    _ctx.signal.addEventListener('abort', onAbort, { once: true });
    activeSession = enqueue;
    console.log('[Redemption] AS connected');

    // Requests that arrived while no AS was connected, or that the AS didn't answer
    // before its connection dropped.
    for (const pending of state.pendingRedemptions.values()) {
      if (pending.status === 'asked') enqueue(pending.req);
      else void acceptAndAsk(state, pending);
    }

    // Drive both directions concurrently. Responses are handled independently of each other,
    // so a failing one doesn't affect the rest.
    const incoming = (async () => {
      for await (const res of stream) {
        if (!res.requestId) continue; // only the initiating response should be empty and ignored
        void handleResponse(state, res);
      }
    })().catch((err) => {
      if (!_ctx.signal.aborted) console.error('[Redemption] AS stream error:', err);
    });

    try {
      while (!_ctx.signal.aborted) {
        const req = sessionQueue.shift();
        if (req) {
          yield req;
          continue;
        }
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = undefined;
      }
      await incoming;
    } finally {
      _ctx.signal.removeEventListener('abort', onAbort);
      // Don't clobber a newer session that may have already taken over this slot.
      if (activeSession === enqueue) activeSession = null;
      console.log('[Redemption] AS disconnected');
    }
  },
}
};
