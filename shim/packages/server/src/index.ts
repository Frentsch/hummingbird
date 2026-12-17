import { createServer as createTcpServer } from 'node:net';
import { createServer as createHttp1Server } from 'node:http';
import { createServer as createHttp2Server } from 'node:http2';
import { connectNodeAdapter, compressionGzip } from '@connectrpc/connect-node';
import {
  createSuiClient,
  createSuiGrpcClient,
  loadKeypairs,
  resolveSigner,
  EventListener,
  DeliveryListener,
  loadConfig,
  openDB,
  deriveEncryptionKeypair,
  typePackageId,
  isdAsIdToU64,
} from '@sui-shim/core';
import type { AppState } from './state.js';
import { createRpcRoutes } from './rpc/handler.js';
import { errorInterceptor } from './rpc/errors.js';
import { handleRedeemRequest } from './rpc/handlers/redemption.js';
import { recoverRedemptions } from './recovery.js';
import { startReservationUpkeep } from './reservation-upkeep.js';

export async function startServer(configPath: string): Promise<void> {
  const config = await loadConfig(configPath);
  const client = createSuiClient(config.sui.network, config.sui.graphql);

  const suiKeypairs = await loadKeypairs({ path: config.sui.keystorePath });
  const asSigner = resolveSigner(suiKeypairs, config.as.walletAddress);
  const clientSigner = resolveSigner(suiKeypairs, config.client.walletAddress);
  const grpcClient = createSuiGrpcClient(config.sui.network, config.sui.grpcUrl);
  const deliveryListener = new DeliveryListener(grpcClient);
  const db = openDB(config.market.dbPath);
  
  const authKeypair = await deriveEncryptionKeypair(clientSigner);

  const state: AppState = {
    config,
    configPath,
    client,
    grpcClient,
    asSigner,
    clientSigner,
    authKeypair,
    interfaceObjects: new Map(),
    deliveryListener,
    pendingRedemptions: new Map(),
    db,
    authServerUrl: config.market.authServerUrl,
  };

  const eventListener = new EventListener(client, grpcClient, typePackageId(config),
    () => (config.as.isdAsId && config.as.asAuthCapId ? isdAsIdToU64(config.as.isdAsId) : undefined),
    (event) => handleRedeemRequest(state, event));
  eventListener.start();

  // Before the RPC server accepts requests, so that every request found is from an earlier run.
  await recoverRedemptions(state);
  // After that, the indexer also knows every reservation delivered while this shim was down.
  startReservationUpkeep(state);

  const rpcHandler = connectNodeAdapter({
    routes: (router) => {
      createRpcRoutes(state)(router);
      for (const handler of router.handlers) {
        console.log(`[debug] registered route: ${handler.requestPath}`);
      }
    },
    acceptCompression: [compressionGzip],
    interceptors: [errorInterceptor],
  });
  
  const h1Server = createHttp1Server(rpcHandler as any);
  const h2Server = createHttp2Server(rpcHandler as any);
  const rpcServer = createTcpServer(socket => {
    function peek() {
      const chunk = socket.read(3) as Buffer | null;
      if (!chunk) { socket.once('readable', peek); return; }
      socket.unshift(chunk);
      if (chunk[0] === 0x50 && chunk[1] === 0x52 && chunk[2] === 0x49) {
        h2Server.emit('connection', socket);
      } else {
        h1Server.emit('connection', socket);
      }
    }
    socket.once('readable', peek);
  });

  rpcServer.on('error', (err: NodeJS.ErrnoException) => {
    console.error(err.code === 'EADDRINUSE'
      ? `Error: port ${config.market.grpcPort} is already in use. Stop the other program or change market.grpcPort in the config`
      : err);
    process.exit(1);
  });
  const { listenAddress, grpcPort } = config.market;
  if (!/^(127\.|::1$|localhost$)/.test(listenAddress)) {
    console.warn(`WARNING: listening on ${listenAddress}. Anyone who can reach port ${grpcPort} there can spend the wallets' funds`);
  }
  rpcServer.listen(grpcPort, listenAddress, () => {
    console.log(`[debug] [gRPC/Connect] listening on ${listenAddress} port ${grpcPort} (HTTP/1.1 + HTTP/2)`);
  });

  const shutdown = () => {
    console.log('Shutting down…');
    eventListener.stop();
    rpcServer.close();
    h1Server.close();
    h2Server.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

// Only auto-start when run directly as a script
const scriptUrl = new URL(import.meta.url);
const argUrl = new URL(process.argv[1]!, 'file://');
if (scriptUrl.pathname === argUrl.pathname) {
  startServer(process.env['SHIM_CONFIG'] ?? 'shim.toml').catch((err) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
  });
}
