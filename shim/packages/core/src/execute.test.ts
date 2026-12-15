import { describe, it, expect } from 'vitest';
import type { ClientWithCoreApi } from '@mysten/sui/client';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import type { Transaction } from '@mysten/sui/transactions';
import { SubmitDeadlineError } from './errors.js';
import { executeTransaction } from './execute.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A client that records what it is asked to do; tx names double as digests. */
function fake() {
  const log: string[] = [];
  const client = {
    core: {
      signAndExecuteTransaction: async ({ transaction }: { transaction: Uint8Array }) => {
        const digest = new TextDecoder().decode(transaction);
        log.push(`start ${digest}`);
        await sleep(5);
        log.push(`end ${digest}`);
        return { $kind: 'Transaction', Transaction: { digest, status: { success: true }, effects: {} } };
      },
      waitForTransaction: async ({ digest }: { digest: string }) => { log.push(`wait ${digest}`); },
    },
  } as unknown as ClientWithCoreApi;
  const tx = (name: string) => ({
    setSenderIfNotSet: () => {},
    build: async () => new TextEncoder().encode(name),
  }) as unknown as Transaction;
  return { client, tx, log };
}

describe('executeTransaction', () => {
  it('runs transactions of one wallet one after the other', async () => {
    const { client, tx, log } = fake();
    const wallet = new Ed25519Keypair();
    await Promise.all([
      executeTransaction(client, wallet, tx('a'), { waitUntilVisible: false }),
      executeTransaction(client, wallet, tx('b')),
    ]);
    expect(log).toEqual(['start a', 'end a', 'wait a', 'start b', 'end b', 'wait b']);
  });

  it('does not send after submitBefore, and goes on with the next transaction', async () => {
    const { client, tx, log } = fake();
    const wallet = new Ed25519Keypair();
    const late = executeTransaction(client, wallet, tx('late'), { submitBefore: performance.now() - 1 });
    const next = executeTransaction(client, wallet, tx('next'));
    await expect(late).rejects.toThrow(SubmitDeadlineError);
    await next;
    expect(log).toEqual(['start next', 'end next', 'wait next']);
  });
});
