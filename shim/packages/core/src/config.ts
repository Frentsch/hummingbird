import { readFile, rename, writeFile } from 'node:fs/promises';
import { parse } from 'smol-toml';
import { z } from 'zod';

const NetworkSchema = z.enum(['testnet', 'mainnet', 'devnet', 'localnet']);

export const DEFAULT_CONFIG_PATH = './shim.toml';

const GraphQLEndpointSchema = z.object({
  url: z.url(),
  // Sent in the header apiKeyHeader, only to this endpoint.
  apiKey: z.string().optional(),
  apiKeyHeader: z.string().default('x-api-key'),
});

export type GraphQLEndpoint = z.infer<typeof GraphQLEndpointSchema>;

// What registering the AS and creating interfaces finds out. Kept in the state file.
const AsStateSchema = z.object({
  isdAsId: z.string().optional(),
  asRegistryId: z.string().optional(),
  asAuthCapId: z.string().optional(),
  sellerAuthTokenId: z.string().optional(),
  interfaces: z.array(z.string()).optional(),
});

const StateSchema = z.object({
  // The deployment that the objects belong to.
  globalRegistryId: z.string(),
  as: AsStateSchema,
});

export const ConfigSchema = z.object({
  sui: z.object({
    network: NetworkSchema,
    grpcUrl: z.string().optional(),
    // GraphQL endpoints in the order to try them. Default: the public one of the network.
    graphql: z.array(GraphQLEndpointSchema).min(1).optional(),
    gasBudget: z.number().int().min(0).default(5_000_000),
    keystorePath: z.string(),
    // The current version of the contracts, which transactions call.
    packageId: z.string(),
    // The first version. Types and events keep its ID after an upgrade. Default: packageId.
    originalPackageId: z.string().optional(),
    globalRegistryId: z.string()
  }),
  // The state can also be set here, but the state file takes precedence.
  as: AsStateSchema.extend({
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

/** shim.toml → shim.state.json, so that each config has its own state. */
export function statePath(configPath: string = DEFAULT_CONFIG_PATH): string {
  return `${configPath.replace(/\.toml$/, '')}.state.json`;
}

/** Load the config, with the state from the state file filled in. */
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
  const config = result.data;
  Object.assign(config.as, await loadAsState(statePath(path), config.sui.globalRegistryId));
  return config;
}

async function loadAsState(path: string, globalRegistryId: string): Promise<z.infer<typeof AsStateSchema>> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`Cannot read state file at ${path}: ${String(err)}`);
  }

  let state: z.infer<typeof StateSchema>;
  try {
    state = StateSchema.parse(JSON.parse(raw));
  } catch (err) {
    throw new Error(`Invalid state file at ${path}: ${String(err)}`);
  }
  if (state.globalRegistryId !== globalRegistryId) {
    console.warn(`Ignoring ${path}: it belongs to the deployment with the GlobalRegistry ${state.globalRegistryId}`);
    return {};
  }
  return state.as;
}

/** Write the state in config.as to the state file of the config at configPath. */
export async function saveState(config: Config, configPath?: string): Promise<void> {
  const path = statePath(configPath);
  const state = { globalRegistryId: config.sui.globalRegistryId, as: AsStateSchema.parse(config.as) };
  // Renaming replaces the file in one step, so that it is never half written.
  await writeFile(`${path}.tmp`, JSON.stringify(state, null, 2) + '\n', 'utf-8');
  await rename(`${path}.tmp`, path);
}
