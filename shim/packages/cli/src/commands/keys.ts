import { Command } from 'commander';
import { KeystoreError, loadKeypairs } from '@sui-shim/core';
import { loadConfig } from '@sui-shim/core';
import { type CliCtx } from '../ctx.js';

export function makeKeysCommand(): Command {
  const keys = new Command('keys').description('Manage the Sui keystore');

  keys.addCommand(
    new Command('list')
      .description('List all Sui addresses in the keystore')
      .option('-c, --config <path>', 'Path to shim.toml', 'shim.toml')
      .action(async (opts: { config: string }) => {
        const config = await loadConfig(opts.config);
        const keypairs = await loadKeypairs({ path: config.sui.keystorePath });
        keypairs.forEach((kp, i) => {
          console.log(`[${i}] ${kp.toSuiAddress()}`);
        });
      }),
  );

  return keys;
}

/** The AS operator's address: as.walletAddress, or the first key in the keystore. */
export function getDefaultAddress(ctx : CliCtx) : string{
  if(ctx.config.as.walletAddress != null) return ctx.config.as.walletAddress;
  if(ctx.keypairs.length >0 && ctx.keypairs[0] != null) return ctx.keypairs[0].toSuiAddress();
  throw new KeystoreError("No configured address found");
}
