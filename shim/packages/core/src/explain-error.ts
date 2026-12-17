import { SimulationError } from '@mysten/sui/client';
import type { SuiClientTypes } from '@mysten/sui/client';
import { SuiTransactionError } from './errors.js';

/** What a Sui error means for the user. The kinds are named after the RPC codes the server reports. */
export interface ExplainedError {
  kind: 'InvalidArgument' | 'NotFound' | 'FailedPrecondition' | 'PermissionDenied' | 'ResourceExhausted' | 'Unavailable';
  message: string;
}

type Abort = [ExplainedError['kind'], string];

const NOT_AUTHORIZED = "The AsAuthCap doesn't belong to this AS or has expired. Register the AS again";

// The abort codes are the constants at the top of the modules in contracts/sources.
const ABORTS: Record<string, Record<string, Abort>> = {
  hummingbird_asset: {
    '0': ['InvalidArgument', "Invalid time interval: it must end after it starts, be at least as long as the asset's minimum duration, and a split must lie inside the asset's interval"],
    '1': ['InvalidArgument', "Invalid bandwidth: the minimum must be above 0 and not exceed the bandwidth or the maximum, a split must be smaller than the asset, and assets can only be combined over time if their bandwidth is equal"],
    '2': ['InvalidArgument', 'Invalid time granularity'],
    '3': ['InvalidArgument', 'Redeeming needs either one interface-pair asset, or an ingress and an egress asset with the same AS, interval and bandwidth'],
    '4': ['InvalidArgument', 'Only assets of the same AS and interface can be combined'],
    '6': ['InvalidArgument', "The assets can't be combined: they don't cover the same interval"],
    '7': ['PermissionDenied', "The wallet isn't allowed to do this: it isn't the buyer or the AS of this asset, or its AsAuthCap is wrong or expired"],
    '8': ['InvalidArgument', "Invalid assets: an asset needs an ingress or egress interface, and combined assets must be adjacent in time or cover the same interval"],
    '9': ['FailedPrecondition', 'The time to accept this redeem request is over'],
    '10': ['FailedPrecondition', 'This redeem request was already accepted'],
    '11': ['FailedPrecondition', "This redeem request wasn't accepted yet"],
    '12': ['FailedPrecondition', "The assets can't be reclaimed yet: the AS still has time to answer"],
  },
  marketplace: {
    '0': ['PermissionDenied', "The asset or AsAuthCap doesn't belong to this AS and interface"],
    '1': ['InvalidArgument', "Invalid interval: it must lie inside the listing's interval and match its time granularity"],
    '2': ['InvalidArgument', "Invalid bandwidth: the part that is bought and the part that remains must both respect the listing's bandwidth limits"],
    '3': ['PermissionDenied', NOT_AUTHORIZED],
    '5': ['InvalidArgument', 'The price is higher than max_price'],
    '6': ['PermissionDenied', "The listing belongs to another seller, or sellerAuthTokenId in the state file isn't the one it was published with"],
    '7': ['FailedPrecondition', "The listing hasn't expired yet"],
  },
  registry: {
    '0': ['FailedPrecondition', 'The AS is already registered'],
    '1': ['FailedPrecondition', 'The interface already exists'],
    '2': ['PermissionDenied', NOT_AUTHORIZED],
    '3': ['FailedPrecondition', 'The marketplace uses another version of its contracts. Update the shim, or set sui.packageId in the config to the current version'],
    '4': ['FailedPrecondition', 'The marketplace already uses this version of its contracts, or a newer one'],
  },
};

export interface ContractAbort {
  module: string;
  functionName?: string | undefined;
  code: string;
}

/** The Move abort behind an error, whether the simulation or the executed transaction reported it. */
export function contractAbortOf(err: unknown): ContractAbort | undefined {
  const error = err instanceof SimulationError ? err.executionError
    : err instanceof SuiTransactionError ? (err.cause as SuiClientTypes.ExecutionError | undefined) : undefined;
  if (error?.$kind === 'MoveAbort') {
    const { abortCode, location } = error.MoveAbort;
    return { module: location?.module ?? 'unknown module', functionName: location?.functionName, code: abortCode };
  }
  // If the abort happens while the endpoint selects the gas, it is only described in the text.
  const text = err instanceof Error
    ? /Move Runtime Abort\. Location: \w+::(\w+)(?:::(\w+))?.*?Abort Code: (\d+)/s.exec(err.message) : undefined;
  return text ? { module: text[1]!, functionName: text[2], code: text[3]! } : undefined;
}

/** Explain the errors a user can do something about. Returns undefined for any other error. */
export function explainError(err: unknown): ExplainedError | undefined {
  if (!(err instanceof Error)) return undefined;

  const abort = contractAbortOf(err);
  if (abort) {
    const { module, functionName, code } = abort;
    const known = ABORTS[module]?.[code];
    if (known) return { kind: known[0], message: known[1] };
    return {
      kind: 'FailedPrecondition',
      message: `The contract refused the transaction: abort code ${code} in ${module}${functionName ? `::${functionName}` : ''}`,
    };
  }

  // The SDK has no error types for the rest, and the GraphQL and gRPC texts differ.
  const text = err.message;
  const gas = /insufficient SUI balance .*account (0x[0-9a-f]+) to satisfy required budget (\d+)/i.exec(text);
  if (gas) {
    return {
      kind: 'FailedPrecondition',
      message: `The wallet ${gas[1]} doesn't have enough SUI to pay for gas: the transaction needs a budget of ${Number(gas[2]) / 1e9} SUI. Send SUI to this address`,
    };
  }
  if (/insufficient ?coin ?balance/i.test(text)) {
    return { kind: 'FailedPrecondition', message: "The wallet doesn't have enough coins for this payment" };
  }
  const missing = /object (0x[0-9a-f]+) (?:was )?not found/i.exec(text);
  if (missing) {
    return {
      kind: 'NotFound',
      message: `Object ${missing[1]} doesn't exist. It was bought, combined, redeemed or removed, or the config is for another network or deployment`,
    };
  }
  const owner = /object (0x[0-9a-f]+) is owned by account address (0x[0-9a-f]+), but given owner\/signer address is (0x[0-9a-f]+)/i.exec(text);
  if (owner) {
    return {
      kind: 'PermissionDenied',
      message: `Object ${owner[1]} belongs to the wallet ${owner[2]}, but the shim uses the wallet ${owner[3]}. Check the wallet addresses and object IDs in the config`,
    };
  }
  if (/\(429\)|too many requests|RESOURCE_EXHAUSTED/i.test(text)) {
    return { kind: 'ResourceExhausted', message: 'The Sui endpoint is limiting our requests. Wait a moment and try again' };
  }
  if (text === 'fetch failed' || /^No connection established/.test(text)) {
    const cause = err.cause instanceof Error ? err.cause.message : text;
    return { kind: 'Unavailable', message: `Can't reach the Sui endpoint: ${cause}` };
  }
  if (/^GraphQL request failed/.test(text)) {
    return { kind: 'Unavailable', message: `The Sui endpoint answered with an error: ${text}` };
  }
  return undefined;
}

/** The text to show to a user for any error. */
export function errorMessage(err: unknown): string {
  return explainError(err)?.message ?? (err instanceof Error ? err.message : String(err));
}
