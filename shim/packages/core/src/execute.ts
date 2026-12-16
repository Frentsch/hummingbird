import type { Keypair } from '@mysten/sui/cryptography';
import { Transaction } from '@mysten/sui/transactions';
import type { ClientWithCoreApi, SuiClientTypes } from '@mysten/sui/client';
import { SubmitDeadlineError, SuiTransactionError } from './errors.js';
import type { SuiGraphQLClient } from './sui-client.js';

export interface TxResult {
  digest: string;
  effects: SuiClientTypes.TransactionEffects;
  objectTypes: Record<string, string>;
  balanceChanges: SuiClientTypes.BalanceChange[];
  events: SuiClientTypes.Event[];
  /** performance.now() right before the transaction was sent. */
  submittedAt: number;
}

export interface ExecuteOptions {
  /** How often to try a transaction that fails on chain. Default 5. */
  attempts?: number;
  /** Don't send the transaction after this point in time (performance.now()). */
  submitBefore?: number;
  /**
   * Wait until the client can see the effects before returning. Default true. Turn it off if
   * the caller reads nothing afterwards; the wallet's next transaction waits for it anyway.
   */
  waitUntilVisible?: boolean;
  /**
   * Don't wait for the wallet's other transactions. Only for transactions that use no objects
   * owned by the wallet. Gas comes from the wallet's address balance, which has no object version
   * that two transactions could both try to use. If the address balance doesn't cover the gas,
   * the transaction runs in the wallet's queue like any other.
   */
  parallel?: boolean;
  /** Digest of a transaction whose effects this one builds on. */
  dependsOn?: string | undefined;
}

// Transactions of one wallet run one after the other: two at once would use the same gas coin.
const queues = new Map<string, Promise<unknown>>();
// The last transaction of each wallet. The GraphQL indexer trails the fullnode, so a client
// must have seen it before it can pick current versions of the wallet's objects.
const lastDigests = new Map<string, string>();
// Gas budgets of the parallel transactions in flight, per wallet.
const reservedGas = new Map<string, bigint>();

/**
 * Sign and execute a transaction.
 * A gRPC client is about a second faster than a GraphQL client, but reads through a GraphQL
 * client can then still return the old state.
 */
export async function executeTransaction(
  client: ClientWithCoreApi,
  signer: Keypair,
  tx: Transaction,
  options: ExecuteOptions = {},
): Promise<TxResult> {
  if (options.parallel) {
    const result = await executeParallel(client, signer, tx, options);
    if (result) return result;
  }
  const address = signer.toSuiAddress();
  const previous = queues.get(address) ?? Promise.resolve();
  const result = previous.then(() => executeNow(client, signer, tx, options));
  queues.set(address, result.catch(() => {}));
  return result;
}

/** Returns undefined, without having sent anything, if the transaction has to go through the queue. */
async function executeParallel(
  client: ClientWithCoreApi,
  signer: Keypair,
  tx: Transaction,
  options: ExecuteOptions,
): Promise<TxResult | undefined> {
  const address = signer.toSuiAddress();
  if (options.dependsOn) await client.core.waitForTransaction({ digest: options.dependsOn });

  const copy = Transaction.from(tx);
  copy.setSenderIfNotSet(address);
  copy.setGasPayment([]); // take the gas from the address balance
  let bytes: Uint8Array;
  let addressBalance: bigint;
  try {
    const [built, { balance }] = await Promise.all([copy.build({ client }), client.core.getBalance({ owner: address })]);
    bytes = built;
    addressBalance = BigInt(balance.addressBalance);
  } catch {
    return undefined; // too little balance, or a transaction that would abort: the queue reports it
  }

  // A transaction that runs out of balance fails on chain, where its arguments are public.
  const budget = BigInt(Transaction.from(bytes).getData().gasData.budget ?? 0);
  const reserved = reservedGas.get(address) ?? 0n;
  if (addressBalance < reserved + budget) return undefined;
  reservedGas.set(address, reserved + budget);
  try {
    const { txn, submittedAt } = await send(client, signer, bytes, options);
    if (options.waitUntilVisible ?? true) await client.core.waitForTransaction({ digest: txn.digest });
    return toTxResult(txn, submittedAt);
  } finally {
    reservedGas.set(address, reservedGas.get(address)! - budget);
  }
}

async function executeNow(
  client: ClientWithCoreApi,
  signer: Keypair,
  tx: Transaction,
  options: ExecuteOptions,
): Promise<TxResult> {
  const { attempts = 5, waitUntilVisible = true, dependsOn } = options;
  const address = signer.toSuiAddress();
  if (dependsOn) await client.core.waitForTransaction({ digest: dependsOn });
  const lastDigest = lastDigests.get(address);
  if (lastDigest) await client.core.waitForTransaction({ digest: lastDigest });

  for (let i = 1; ; i++) {
    // Building simulates the transaction, so one that would abort is usually never sent.
    tx.setSenderIfNotSet(address);
    const { txn, submittedAt } = await send(client, signer, await tx.build({ client }), options);

    // GraphQL is served from an indexer that trails the fullnode. Wait until it has
    // indexed this transaction, so the next transaction built from GraphQL sees the
    // new object versions (gas coin, AsAuthCap, ...) instead of stale ones.
    lastDigests.set(address, txn.digest);
    if (waitUntilVisible) await client.core.waitForTransaction({ digest: txn.digest });

    if (!txn.status.success && i < attempts) {
      console.log(`${txn.status.error.$kind}`);
      continue;
    }
    return toTxResult(txn, submittedAt);
  }
}

const INCLUDE = { effects: true, balanceChanges: true, objectTypes: true, events: true } as const;
type ExecutedTransaction = SuiClientTypes.Transaction<typeof INCLUDE>;

async function send(
  client: ClientWithCoreApi,
  signer: Keypair,
  transaction: Uint8Array,
  { submitBefore = Infinity }: ExecuteOptions,
): Promise<{ txn: ExecutedTransaction; submittedAt: number }> {
  const submittedAt = performance.now();
  if (submittedAt > submitBefore) {
    throw new SubmitDeadlineError('Transaction not sent: too close to its deadline');
  }
  const result = await client.core.signAndExecuteTransaction({ signer, transaction, include: INCLUDE });
  return { txn: result.$kind === 'Transaction' ? result.Transaction : result.FailedTransaction, submittedAt };
}

function toTxResult(txn: ExecutedTransaction, submittedAt: number): TxResult {
  if (!txn.status.success) {
    throw new SuiTransactionError(`Transaction failed: ${txn.status.error?.message ?? 'unknown error'}`, txn.digest, { cause: txn.status.error });
  }
  if (!txn.effects) {
    throw new SuiTransactionError('Transaction executed but no effects returned', txn.digest);
  }
  return {
    digest: txn.digest,
    effects: txn.effects,
    objectTypes: txn.objectTypes ?? {},
    balanceChanges: txn.balanceChanges ?? [],
    events: txn.events ?? [],
    submittedAt,
  };
}

export async function dryRunTransaction(
  client: SuiGraphQLClient,
  signer: Keypair,
  tx: Transaction,
): Promise<{ effects: SuiClientTypes.TransactionEffects }> {
  tx.setSenderIfNotSet(signer.toSuiAddress());
  const result = await client.simulateTransaction({
    transaction: tx,
    include: { effects: true },
  });

  const txn = result.$kind === 'Transaction' ? result.Transaction : result.FailedTransaction;

  if (!txn.status.success) {
    throw new SuiTransactionError(
      `Dry-run failed: ${txn.status.error?.message ?? 'unknown error'}`,
    );
  }

  if (!txn.effects) {
    throw new SuiTransactionError('Simulation returned no effects');
  }

  return { effects: txn.effects };
}
