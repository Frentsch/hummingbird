import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Command, Option } from 'commander';
import { isValidSuiObjectId } from '@mysten/sui/utils';
import { createKeystore, loadKeypairs } from '@sui-shim/core';

interface InitOptions {
  config: string;
  network: string;
  packageId: string;
  originalPackageId?: string;
  globalRegistryId: string;
  authServerUrl: string;
  keystore?: string;
}

export function makeInitCommand(): Command {
  return new Command('init')
    .description('Create a wallet and a config file, and show the address to fund')
    .option('-c, --config <path>', 'Config file to create', 'shim.toml')
    .addOption(new Option('--network <network>', 'Sui network')
      .choices(['testnet', 'mainnet', 'devnet', 'localnet']).default('testnet'))
    .requiredOption('--package-id <id>', 'Package ID of the contracts')
    .option('--original-package-id <id>', 'Package ID of their first version, if they were upgraded')
    .requiredOption('--global-registry-id <id>', 'GlobalRegistry object ID')
    .option('--auth-server-url <url>', 'Auth-server, only used to register an AS', 'http://localhost:9092')
    .option('--keystore <path>', 'Keystore whose first key to use, created if it does not exist (default: sui.keystore next to the config)')
    .action(init);
}

async function init(opts: InitOptions): Promise<void> {
  for (const id of [opts.packageId, opts.globalRegistryId, opts.originalPackageId]) {
    if (id !== undefined && !isValidSuiObjectId(id)) throw new Error(`Not a Sui object ID: ${id}`);
  }
  const configPath = resolve(opts.config);
  if (existsSync(configPath)) throw new Error(`${configPath} already exists. Choose another file with --config`);

  const keystorePath = resolve(opts.keystore ?? resolve(dirname(configPath), 'sui.keystore'));
  const keystoreExists = existsSync(keystorePath);
  const wallet = keystoreExists ? (await loadKeypairs({ path: keystorePath }))[0] : await createKeystore(keystorePath);
  if (!wallet) throw new Error(`The keystore ${keystorePath} contains no keys`);
  const address = wallet.toSuiAddress();
  console.log(keystoreExists
    ? `Using the wallet ${address} from ${keystorePath}`
    : `Created the wallet ${address} in ${keystorePath}\n`
      + 'Back this file up and keep it secret: it is the only copy of the key to your funds and reservations.');

  await writeFile(configPath, configFile(opts, keystorePath, address, resolve(dirname(configPath), 'reservations.db')), { flag: 'wx' });
  console.log(`Created the config ${configPath}`);

  console.log(`\nSend SUI to this address before buying assets or registering an AS:\n  ${address}`);
  if (opts.network === 'testnet' || opts.network === 'devnet') {
    console.log(`The faucet gives some for free: https://faucet.sui.io/?address=${address}`);
  } else if (opts.network === 'localnet') {
    console.log(`The local faucet gives some for free: sui client faucet --address ${address}`);
  }
  console.log(`\nThen start the shim:\n  sui-shim daemon --config ${configPath}`);
}

function configFile(opts: InitOptions, keystorePath: string, address: string, dbPath: string): string {
  const grpcUrl = opts.network === 'localnet' ? 'http://127.0.0.1:9000' : `fullnode.${opts.network}.sui.io:443`;
  // A JSON string is also a valid TOML string.
  const str = (value: string) => JSON.stringify(value);
  return `[sui]
network = ${str(opts.network)}
grpcUrl = ${str(grpcUrl)}
gasBudget = 50_000_000
keystorePath = ${str(keystorePath)}
packageId = ${str(opts.packageId)}
${opts.originalPackageId ? `originalPackageId = ${str(opts.originalPackageId)}\n` : ''}globalRegistryId = ${str(opts.globalRegistryId)}

# The wallet that registers the AS and sells its assets.
[as]
walletAddress = ${str(address)}

# The wallet that buys and redeems assets.
[client]
walletAddress = ${str(address)}

[market]
authServerUrl = ${str(opts.authServerUrl)}
listenAddress = "127.0.0.1"
grpcPort = 9091
dbPath = ${str(dbPath)}
`;
}
