import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Transaction } from '@mysten/sui/transactions';
import type { ExecuteOptions, RedeemRequestReceived } from '@sui-shim/core';
import { RedeemAssetFromASResponse, ReservationInfo } from '../gen/hummingbird/v1/redemption_pb.js';
import type { RedeemAssetFromASRequest } from '../gen/hummingbird/v1/redemption_pb.js';
import type { AppState } from '../../state.js';
import { createRedemptionServiceImpl, handleRedeemRequest } from './redemption.js';

const chain = vi.hoisted(() => ({
  execute: undefined as unknown as (tx: Transaction, options: ExecuteOptions) => Promise<unknown>,
}));
vi.mock('@sui-shim/core', async (original) => ({
  ...(await original<typeof import('@sui-shim/core')>()),
  sealToPublicKey: async (_key: Uint8Array, data: Uint8Array) => data,
  executeTransaction: (_client: unknown, _signer: unknown, tx: Transaction, options: ExecuteOptions) => chain.execute(tx, options),
}));
const { SubmitDeadlineError } = await import('@sui-shim/core');

const ID = '0x' + '1'.repeat(64);
const START = new Date('2026-01-01T00:00:00Z').getTime();

/** The transactions sent so far, e.g. "7.0 accept". */
let sent: string[];
/** How long building a transaction takes, and how long executing it. */
let buildMs: number;
const EXECUTE_MS = 600;
let failing: string | undefined;
let state: AppState;
let disconnect: (() => void)[];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = () => ((Date.now() - START) / 1000).toFixed(1);

beforeEach(() => {
  vi.useFakeTimers({ now: START, toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  sent = [];
  buildMs = 0;
  failing = undefined;
  disconnect = [];
  state = { config: { sui: { packageId: '0x2' }, as: { asAuthCapId: '0x3' } }, pendingRedemptions: new Map() } as unknown as AppState;
  chain.execute = async (tx, options) => {
    const name = tx.getData().commands.map((c) => c.MoveCall!.function.split('_')[0]).join('+');
    await sleep(buildMs);
    if (performance.now() > (options.submitBefore ?? Infinity)) throw new SubmitDeadlineError('too late');
    const submittedAt = performance.now();
    sent.push(`${seconds()} ${name}${options.dependsOn ? ` after ${options.dependsOn}` : ''}`);
    await sleep(EXECUTE_MS);
    if (name === failing) throw new Error('aborted');
    return { digest: name, submittedAt };
  };
});

afterEach(async () => {
  for (const close of disconnect) close();
  await vi.advanceTimersByTimeAsync(60_000);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Connect an AS that answers after answerMs, or never. Returns what it was asked. */
function connectAs(answerMs?: number, error?: string) {
  const asked: string[] = [];
  const answers: RedeemAssetFromASResponse[] = [];
  let wake = () => {};
  const abort = new AbortController();
  async function* stream() {
    while (!abort.signal.aborted) {
      const answer = answers.shift();
      if (answer) yield answer;
      else await new Promise<void>((resolve) => { wake = resolve; });
    }
  }
  const requests = createRedemptionServiceImpl(state).redeemASAsset!(stream(), { signal: abort.signal } as any);
  void (async () => {
    for await (const req of requests as AsyncIterable<RedeemAssetFromASRequest>) {
      asked.push(seconds());
      if (answerMs === undefined) continue;
      setTimeout(() => {
        answers.push(new RedeemAssetFromASResponse({
          requestId: req.requestId,
          result: error ? { case: 'error', value: error } : { case: 'resInfo', value: new ReservationInfo({ reservationId: 5 }) },
        }));
        wake();
      }, answerMs);
    }
  })();
  const close = () => { abort.abort(); wake(); };
  disconnect.push(close);
  return { asked, close };
}

/** The listener reports a request that was executed ageMs ago. */
function request(ageMs = 0) {
  handleRedeemRequest(state, {
    kind: 'received', requestObjectId: ID, publicKey: new Uint8Array(32), ingressId: 1, egressId: 2, bandwidth: 10,
    startTime: 0n, expTime: 60n, reclaimableAtMs: Date.now() - ageMs + 10_000, acceptWindowMs: 10_000, acceptLockMs: 10_000,
  } as RedeemRequestReceived);
}

const run = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('redemption on the AS side', () => {
  it('accepts and delivers in one transaction if the AS answers in time', async () => {
    const { asked } = connectAs(500);
    await run(0);
    request();
    await run(30_000);
    expect(asked).toEqual(['0.0']);
    expect(sent).toEqual(['0.5 accept+deliver']);
    expect(state.pendingRedemptions.size).toBe(0);
  });

  it('accepts after 7 s if the AS has not answered, and delivers separately', async () => {
    connectAs(9_000);
    await run(0);
    request();
    await run(30_000);
    expect(sent).toEqual(['7.0 accept', '9.0 deliver after accept']);
  });

  it('counts the 7 s from when the request was executed', async () => {
    connectAs(9_000);
    await run(0);
    request(1_500);
    await run(30_000);
    expect(sent).toEqual(['5.5 accept', '9.0 deliver after accept']);
  });

  it('waits for an accept that is on its way when the answer arrives', async () => {
    connectAs(7_300);
    await run(0);
    request();
    await run(30_000);
    expect(sent).toEqual(['7.0 accept', '7.6 deliver after accept']);
  });

  it('accepts first if the combined transaction is not ready in time', async () => {
    buildMs = 300;
    connectAs(6_800);
    await run(0);
    request();
    await run(30_000);
    expect(sent).toEqual(['7.4 accept', '8.3 deliver after accept']);
  });

  it('does not deliver if accepting failed', async () => {
    failing = 'accept';
    connectAs(7_300);
    await run(0);
    request();
    await run(30_000);
    expect(sent).toEqual(['7.0 accept']);
  });

  it('rejects when the AS never answers', async () => {
    connectAs();
    await run(0);
    request();
    await run(30_000);
    expect(sent).toEqual(['7.0 accept', '14.0 reject after accept']);
  });

  it('rejects without accepting when the AS answers with an error', async () => {
    connectAs(500, 'no capacity');
    await run(0);
    request();
    await run(30_000);
    expect(sent).toEqual(['0.5 reject']);
  });

  it('accepts nothing while no AS is connected', async () => {
    request();
    await run(30_000);
    expect(sent).toEqual([]);
    expect(state.pendingRedemptions.size).toBe(0);
  });

  it('asks an AS that connects after 7 s only once the request is accepted', async () => {
    request();
    await run(8_000);
    const { asked } = connectAs(500);
    await run(30_000);
    expect(asked).toEqual(['8.6']);
    expect(sent).toEqual(['8.0 accept', '9.1 deliver after accept']);
  });

  it('asks again when the AS reconnects before it answered', async () => {
    const first = connectAs();
    await run(0);
    request();
    await run(1_000);
    first.close();
    await run(1_000);
    const second = connectAs(500);
    await run(30_000);
    expect([first.asked, second.asked]).toEqual([['0.0'], ['2.0']]);
    expect(sent).toEqual(['2.5 accept+deliver']);
  });

  it('asks the AS once when it connects twice during the accept', async () => {
    request();
    await run(8_000);
    const first = connectAs();
    await run(100);
    first.close();
    await run(100);
    const second = connectAs(500);
    await run(30_000);
    expect([first.asked, second.asked]).toEqual([[], ['8.6']]);
    expect(sent).toEqual(['8.0 accept', '9.1 deliver after accept']);
  });
});
