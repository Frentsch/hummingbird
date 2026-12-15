import type { Keypair } from '@mysten/sui/cryptography';
import type { Transaction } from '@mysten/sui/transactions';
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
}

// Transactions of one wallet run one after the other: two at once would use the same gas coin.
const queues = new Map<string, Promise<unknown>>();
// The last transaction of each wallet. The GraphQL indexer trails the fullnode, so a client
// must have seen it before it can pick current versions of the wallet's objects.
const lastDigests = new Map<string, string>();

/**
 * Sign and execute a transaction.
 * A gRPC client is about a second faster than a GraphQL client, but reads through a GraphQL
 * client can then still return the old state.
 */
export function executeTransaction(
  client: ClientWithCoreApi,
  signer: Keypair,
  tx: Transaction,
  options: ExecuteOptions = {},
): Promise<TxResult> {
  const address = signer.toSuiAddress();
  const previous = queues.get(address) ?? Promise.resolve();
  const result = previous.then(() => executeNow(client, signer, tx, options));
  queues.set(address, result.catch(() => {}));
  return result;
}

async function executeNow(
  client: ClientWithCoreApi,
  signer: Keypair,
  tx: Transaction,
  { attempts = 5, submitBefore = Infinity, waitUntilVisible = true }: ExecuteOptions,
): Promise<TxResult> {
  const address = signer.toSuiAddress();
  const lastDigest = lastDigests.get(address);
  if (lastDigest) await client.core.waitForTransaction({ digest: lastDigest });

  for(var i=0;i<attempts;i++) {
    // Building simulates the transaction, so one that would abort is usually never sent.
    tx.setSenderIfNotSet(address);
    const bytes = await tx.build({ client });
    const submittedAt = performance.now();
    if (submittedAt > submitBefore) {
      throw new SubmitDeadlineError('Transaction not sent: too close to its deadline');
    }
    const result = await client.core.signAndExecuteTransaction({
      signer,
      transaction: bytes,
      include: {
        effects: true,
        balanceChanges: true,
        objectTypes: true,
        events: true,
      },
    });


    const txn = result.$kind === 'Transaction' ? result.Transaction : result.FailedTransaction;

    // GraphQL is served from an indexer that trails the fullnode. Wait until it has
    // indexed this transaction, so the next transaction built from GraphQL sees the
    // new object versions (gas coin, AsAuthCap, ...) instead of stale ones.
    lastDigests.set(address, txn.digest);
    if (waitUntilVisible) await client.core.waitForTransaction({ digest: txn.digest });

    if (!txn.status.success) {
      console.log(`${txn.status.error.$kind}`)
      if(i==attempts-1)
        throw new SuiTransactionError(
          `Transaction failed: ${txn.status.error?.message ?? 'unknown error'}`,
          txn.digest,
        );
      continue;
    }

    const effects = txn.effects;
    if (!effects) {
      throw new SuiTransactionError(
        'Transaction executed but no effects returned',
        txn.digest,
      );
    }

    return {
      digest: txn.digest,
      effects,
      objectTypes: txn.objectTypes ?? {},
      balanceChanges: txn.balanceChanges ?? [],
      events: txn.events ?? [],
      submittedAt,
    };
  }
  throw new SuiTransactionError(
    'Failed to execute transaction after 5 attempts'
  );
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
