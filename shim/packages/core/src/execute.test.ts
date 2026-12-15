import { describe, it, expect } from 'vitest';
import type { ClientWithCoreApi } from '@mysten/sui/client';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction } from '@mysten/sui/transactions';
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

  describe('parallel', () => {
    const BUDGET = 1_000n;

    /** Like fake(), but for real transactions, which the client resolves to pay with a coin if payment is unset. */
    function fakeChain(addressBalance: bigint) {
      const log: string[] = [];
      const client = {
        core: {
          getBalance: async () => ({ balance: { addressBalance: String(addressBalance) } }),
          resolveTransactionPlugin: () => async (data: any, _options: unknown, next: () => Promise<void>) => {
            data.gasData.payment ??= [{ objectId: '0x' + 'c'.repeat(64), version: '1', digest: '1'.repeat(32) }];
            await next();
          },
          signAndExecuteTransaction: async ({ transaction }: { transaction: Uint8Array }) => {
            const { commands, gasData } = Transaction.from(transaction).getData();
            const name = `${commands[0]!.MoveCall!.function} with ${gasData.payment!.length ? 'coin' : 'address balance'}`;
            log.push(`start ${name}`);
            await sleep(20);
            log.push(`end ${name}`);
            return { $kind: 'Transaction', Transaction: { digest: name, status: { success: true }, effects: {} } };
          },
          waitForTransaction: async ({ digest }: { digest: string }) => { log.push(`wait ${digest}`); },
        },
      } as unknown as ClientWithCoreApi;
      const tx = (name: string) => {
        const t = new Transaction();
        t.moveCall({ target: `0x2::m::${name}` });
        t.setGasPrice(1);
        t.setGasBudget(BUDGET);
        t.setExpiration({ Epoch: 1 });
        return t;
      };
      return { client, tx, log };
    }
    const options = { parallel: true, waitUntilVisible: false };

    it('sends transactions of one wallet at the same time, paid from the address balance', async () => {
      const { client, tx, log } = fakeChain(2n * BUDGET);
      const wallet = new Ed25519Keypair();
      await Promise.all([executeTransaction(client, wallet, tx('a'), options), executeTransaction(client, wallet, tx('b'), options)]);
      expect(log.slice(0, 2).sort()).toEqual(['start a with address balance', 'start b with address balance']);
      expect(log).toHaveLength(4);
    });

    it('uses the queue when the address balance does not cover all transactions in flight', async () => {
      const { client, tx, log } = fakeChain(2n * BUDGET - 1n);
      const wallet = new Ed25519Keypair();
      await Promise.all([executeTransaction(client, wallet, tx('a'), options), executeTransaction(client, wallet, tx('b'), options)]);
      expect(log.filter((l) => l.startsWith('start')).map((l) => l.replace(/^start . /, '')).sort()).toEqual(['with address balance', 'with coin']);

      // The budget is free again afterwards.
      log.length = 0;
      await executeTransaction(client, wallet, tx('c'), options);
      expect(log[0]).toBe('start c with address balance');
    });

    it('waits for the transaction it depends on, and does not send after submitBefore', async () => {
      const { client, tx, log } = fakeChain(BUDGET);
      const wallet = new Ed25519Keypair();
      await executeTransaction(client, wallet, tx('a'), { ...options, dependsOn: 'accept' });
      expect(log.slice(0, 2)).toEqual(['wait accept', 'start a with address balance']);
      log.length = 0;
      await expect(executeTransaction(client, wallet, tx('late'), { ...options, submitBefore: performance.now() - 1 })).rejects.toThrow(SubmitDeadlineError);
      expect(log).toEqual([]);
    });
  });
});
