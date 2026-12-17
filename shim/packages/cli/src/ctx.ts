import {
  createSuiClient,
  loadKeypairs,
  resolveSigner,
  executeTransaction,
  loadConfig,
} from '@sui-shim/core';
import type { SuiGraphQLClient, TxResult, Config } from '@sui-shim/core';
import type { Transaction } from '@mysten/sui/transactions';
import type { Keypair } from '@mysten/sui/cryptography';

export interface CliCtx {
  client: SuiGraphQLClient;
  /** AS operator wallet (as.walletAddress): registers, creates interfaces and listings. */
  signer: Keypair;
  /** Buyer wallet (client.walletAddress): buys and redeems assets. */
  clientSigner: Keypair;
  config: Config;
  configPath: string;
  keypairs: Array<Keypair>;
}

export async function makeCtx(configPath: string): Promise<CliCtx> {
  const config = await loadConfig(configPath);
  const client = createSuiClient(config.sui.network, config.sui.graphql);
  const keypairs = await loadKeypairs({ path: config.sui.keystorePath });
  const signer = resolveSigner(keypairs, config.as.walletAddress);
  const clientSigner = resolveSigner(keypairs, config.client.walletAddress);
  return { client, signer, clientSigner, config, configPath, keypairs };
}

export async function runTx(ctx: CliCtx, tx: Transaction, signer: Keypair = ctx.signer): Promise<TxResult> {
  const result = await executeTransaction(
    ctx.client,
    signer,
    tx,
  );
  console.log(`✓ digest: ${result.digest}`);
  console.log(`  status: ${result.effects.status.success ? 'success' : 'failure'}`);
  return result;
}
