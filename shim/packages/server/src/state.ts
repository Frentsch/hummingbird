import type { SuiGraphQLClient, SuiGrpcClient, Config, DeliveryListener, SqliteDb, AuthKeypair } from '@sui-shim/core';
import type { Keypair } from '@mysten/sui/cryptography';
import type { RedeemAssetFromASRequest } from './rpc/gen/hummingbird/v1/redemption_pb.js';

export interface PendingRedemption {
  requestObjectId: string;
  publicKey: Uint8Array;
  req: RedeemAssetFromASRequest;
  acceptLockMs: number;
  /** new: not accepted on chain yet; asked: accepted and sent to the AS. */
  status: 'new' | 'accepting' | 'asked';
  /** Latest time (performance.now()) to send the delivery. Meaningful once accepted. */
  deliverBefore: number;
  /** The accept transaction, which the delivery or rejection builds on. */
  acceptDigest?: string;
}

export interface AppState {
  config: Config;
  /** Path the config was loaded from; registration writes new object IDs back to it. */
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
