import type { SuiGraphQLClient, SuiGrpcClient, Config, DeliveryListener, SqliteDb, AuthKeypair } from '@sui-shim/core';
import type { Keypair } from '@mysten/sui/cryptography';
import type { RedeemAssetFromASRequest } from './rpc/gen/hummingbird/v1/redemption_pb.js';

export interface PendingRedemption {
  requestObjectId: string;
  publicKey: Uint8Array;
  req: RedeemAssetFromASRequest;
  acceptLockMs: number;
  /** When (performance.now()) the request is accepted if the AS hasn't answered by then. */
  acceptAt: number;
  /** Latest time (performance.now()) to send the delivery. Later once the request is accepted. */
  deliverBefore: number;
  /** The AS session that was asked for a reservation. */
  askedIn?: AsSession;
  /** Set once accepting started; resolves to whether it worked. */
  accepted?: Promise<boolean>;
  /** The accept transaction, which the delivery or rejection builds on. */
  acceptDigest?: string;
}

/** Sends a request to the connected AS. */
export type AsSession = (req: RedeemAssetFromASRequest) => void;

export interface AppState {
  config: Config;
  /** Path the config was loaded from; registration writes new object IDs to the state file next to it. */
  configPath: string;
  client: SuiGraphQLClient;
  grpcClient: SuiGrpcClient;
  asSigner: Keypair;
  clientSigner: Keypair;
  /** Derived from clientSigner; reservations are encrypted for it. */
  authKeypair: AuthKeypair;
  interfaceObjects: Map<number, string>;
  deliveryListener: DeliveryListener;
  /** requestId → redemption that the AS has not answered yet. */
  pendingRedemptions: Map<bigint, PendingRedemption>;
  db: SqliteDb;
  authServerUrl: string | undefined;
}
