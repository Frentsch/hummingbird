import { readFile, writeFile } from 'node:fs/promises';
import { parse, stringify } from 'smol-toml';
import { z } from 'zod';

const NetworkSchema = z.enum(['testnet', 'mainnet', 'devnet', 'localnet']);

export const DEFAULT_CONFIG_PATH = './shim.toml';

export const ConfigSchema = z.object({
  sui: z.object({
    network: NetworkSchema,
    grpcUrl: z.string().optional(),
    gasBudget: z.number().int().min(0).default(5_000_000),
    keystorePath: z.string(),
    // The current version of the contracts, which transactions call.
    packageId: z.string(),
    // The first version. Types and events keep its ID after an upgrade. Default: packageId.
    originalPackageId: z.string().optional(),
    globalRegistryId: z.string()
  }),
  as: z.object({
    isdAsId: z.string().optional(),
    asRegistryId: z.string().optional(),
    asAuthCapId: z.string().optional(),
    sellerAuthTokenId: z.string().optional(),
    interfaces: z.array(z.string()).optional(),
    walletAddress: z.string().optional(),
  }),
  client: z.object({
    timeoutSecs: z.number().int().min(1).default(60).default(60),
    walletAddress: z.string().optional(),
  }),
  market: z.object({
    authServerUrl: z.string(),
    // Nothing authenticates callers, so whoever can reach this address can spend the wallets' funds.
    listenAddress: z.string().default('127.0.0.1'),
    grpcPort: z.number().int().min(1).max(65535).default(9091),
    dbPath: z.string(),
    coinType: z.string().default("0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI"),
    // Used for Info's currency_exponent only if the coin's on-chain metadata cannot be read.
    coinExponent: z.int().default(9),
  }),
});

export type Config = z.infer<typeof ConfigSchema>;

/** The package ID in the names of the contracts' types and events, which upgrades don't change. */
export function typePackageId(config: { sui: Pick<Config['sui'], 'packageId' | 'originalPackageId'> }): string {
  return config.sui.originalPackageId ?? config.sui.packageId;
}

export async function loadConfig(path?: string): Promise<Config> {
  path = path ?? DEFAULT_CONFIG_PATH;
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (err) {
    throw new Error(`Cannot read config file at ${path}: ${String(err)}`);
  }

  let parsed: unknown;
  try {
    parsed = parse(raw);
  } catch (err) {
    throw new Error(`Failed to parse TOML config at ${path}: ${String(err)}`);
  }

  const result = ConfigSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid config at ${path}:\n${issues}`);
  }
  return result.data;
}

export async function saveConfig(config: Config, path?: string, ): Promise<void> {
  await writeFile(path??DEFAULT_CONFIG_PATH, stringify(config), 'utf-8');
}
