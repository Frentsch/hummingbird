import type { ServiceImpl } from '@connectrpc/connect';
import { Timestamp } from '@bufbuild/protobuf';
import type { Transaction } from '@mysten/sui/transactions';
import type { RedemptionService as IRedemptionService } from '../gen/hummingbird/v1/redemption_connect.js';
import { RedeemAssetFromASRequest } from '../gen/hummingbird/v1/redemption_pb.js';
import type { RedeemAssetFromASResponse } from '../gen/hummingbird/v1/redemption_pb.js';
import {
  buildAcceptAndDeliver,
  buildAcceptRedemption,
  buildDeliverReservation,
  buildRejectRedemption,
  executeTransaction,
  sealToPublicKey,
  SubmitDeadlineError,
} from '@sui-shim/core';
import type { DeliverReservationParams, ExecuteOptions, RedeemRequestReceived, TxResult } from '@sui-shim/core';
import type { AppState, AsSession, PendingRedemption } from '../../state.js';

// The RedemptionService.RedeemASAsset bidi stream:
//   client sends RedeemAssetFromASResponse (reservation answers from the AS)
//   server sends RedeemAssetFromASRequest (redemption requests pushed from chain events)
//
// A request goes through these steps:
//   1. The event listener reports it (handleRedeemRequest) and the AS is asked for a reservation.
//   2. The answer goes on chain. A delivery accepts the request in the same transaction, because
//      the buyer can't reclaim the assets during the accept window anyway.
//   3. If the AS hasn't answered shortly before the window ends, the shim accepts the request
//      on its own, which locks the assets for longer. A delivery then follows separately.
//
// Only one AS is ever connected at a time, so a single slot (rather than a keyed map) is
// enough to track the active session's push function.
let activeSession: AsSession | null = null;

// No delivery is sent this close to the end of the accept window or the lock. One that arrives after the buyer
// reclaimed the assets aborts, but its content is public, so the buyer would have the key too.
// Requests are accepted at this point too, which leaves the accept the same time to arrive.
const DELIVERY_MARGIN_MS = 3_000;
const MAX_ERROR_LENGTH = 256;

/** The correlator the AS sees: the low 8 bytes of the request's object ID. */
function requestIdOf(requestObjectId: string): bigint {
  return BigInt('0x' + requestObjectId.replace(/^0x/, '').slice(-16));
}

export function handleRedeemRequest(state: AppState, event: RedeemRequestReceived): void {
  const requestId = requestIdOf(event.requestObjectId);
  if (state.pendingRedemptions.has(requestId)) return;
  // Counts from when the request was executed, going by this machine's clock. A clock that is
  // behind makes the shim act later, but a transaction that would abort is not sent, so that
  // only matters if the window ends while the transaction is on its way.
  const age = Math.max(0, Date.now() - (event.reclaimableAtMs - event.acceptWindowMs));
  const acceptAt = performance.now() - age + event.acceptWindowMs - DELIVERY_MARGIN_MS;
  const pending: PendingRedemption = {
    requestObjectId: event.requestObjectId,
    publicKey: event.publicKey,
    acceptLockMs: event.acceptLockMs,
    acceptAt,
    deliverBefore: acceptAt,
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
  setTimeout(() => {
    // Without an AS there is no point in locking the assets. One that connects later is asked then.
    if (activeSession && state.pendingRedemptions.has(requestId)) void accept(state, pending);
  }, acceptAt - performance.now());
  // If no AS connects in time, the request can't be accepted any more and the buyer reclaims it.
  setTimeout(() => {
    if (!pending.accepted) state.pendingRedemptions.delete(requestId);
  }, event.acceptWindowMs);
  void ask(state, pending);
}

async function ask(state: AppState, pending: PendingRedemption): Promise<void> {
  if (!activeSession) return;
  // This late, the buyer may take the assets back before the AS answers, so lock them first.
  if (performance.now() >= pending.acceptAt && !(await accept(state, pending))) return;
  if (!activeSession || pending.askedIn === activeSession) return;
  pending.askedIn = activeSession;
  activeSession(pending.req);
}

/** Accept the request on chain, once. Returns whether it worked. */
function accept(state: AppState, pending: PendingRedemption): Promise<boolean> {
  return pending.accepted ??= (async () => {
    const requestId = pending.req.requestId;
    try {
      const result = await executeAsTx(state, buildAcceptRedemption(escrowParams(state, pending)));
      // The lock starts when the transaction executes, so counting from before it was sent is
      // safe and doesn't depend on this clock agreeing with the chain's.
      pending.acceptDigest = result.digest;
      pending.deliverBefore = result.submittedAt + pending.acceptLockMs - DELIVERY_MARGIN_MS;
    } catch (err) {
      console.error(`[Redemption] ${pending.requestObjectId}: not accepted, the buyer can reclaim the assets:`, err);
      state.pendingRedemptions.delete(requestId);
      return false;
    }
    setTimeout(() => {
      // Nothing was delivered and a late answer is ignored, so the buyer can have the assets back.
      if (state.pendingRedemptions.delete(requestId)) void reject(state, pending, 'The AS did not answer in time');
    }, Math.max(0, pending.deliverBefore - performance.now()));
    return true;
  })();
}

async function handleResponse(state: AppState, res: RedeemAssetFromASResponse): Promise<void> {
  const pending = state.pendingRedemptions.get(res.requestId);
  if (!pending?.askedIn) {
    // TODO tell the AS to release this reservation once its protocol has a message for it
    if (res.result.case === 'resInfo') {
      console.warn(`[Redemption] Answer for request ${res.requestId} came too late, reservation ${res.result.value.reservationId} stays allocated at the AS`);
    }
    return;
  }
  state.pendingRedemptions.delete(res.requestId);

  if (res.result.case !== 'resInfo') {
    await pending.accepted;
    await reject(state, pending, res.result.value || 'The AS sent an empty answer');
    return;
  }
  const resInfo = res.result.value;
  try {
    const encryptedReservation = await sealToPublicKey(pending.publicKey, resInfo.authenticationKey);
    await deliver(state, pending, {
      ...escrowParams(state, pending),
      encryptedReservation,
      resId: BigInt(resInfo.reservationId),
      bwRounded: BigInt(resInfo.bandwithRounded),
      bwDataplaneEncoding: resInfo.bwDataplaneEncoding,
    });
    console.log(`[Redemption] ${pending.requestObjectId}: delivered reservation ${resInfo.reservationId}`);
  } catch (err) {
    console.error(`[Redemption] ${pending.requestObjectId}: reservation ${resInfo.reservationId} was not delivered, but stays allocated at the AS:`, err);
  }
}

async function deliver(state: AppState, pending: PendingRedemption, params: DeliverReservationParams): Promise<void> {
  if (!pending.accepted) {
    try {
      await executeAsTx(state, buildAcceptAndDeliver(params), { submitBefore: pending.deliverBefore });
      return;
    } catch (err) {
      // Not sent, so there is still time to accept first.
      if (!(err instanceof SubmitDeadlineError)) throw err;
    }
  }
  if (!(await accept(state, pending))) throw new Error('The request could not be accepted');
  await executeAsTx(state, buildDeliverReservation(params), { submitBefore: pending.deliverBefore, dependsOn: pending.acceptDigest });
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
  return {
    packageId: state.config.sui.packageId,
    redeemRequestId: pending.requestObjectId,
    asAuthCapId: state.config.as.asAuthCapId!, // the event listener reports nothing without it
  };
}

// Uses gRPC because the GraphQL indexer may not know the request yet, and waiting for it would
// use up much of the escrow's time limits. One attempt: a failed delivery must not be repeated.
// Parallel, because the time limits of all open requests run at once. That works because the AsAuthCap
// is a party object, which any number of transactions can read at the same time.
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
    for (const pending of state.pendingRedemptions.values()) void ask(state, pending);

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
