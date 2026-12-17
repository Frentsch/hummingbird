import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bcs } from '@mysten/sui/bcs';
import { EventListener } from './event-listener.js';

const PACKAGE = '0x' + '1'.repeat(64);
const AS = 0x1_ff00_0000_0111n;
const BUYER = '0x' + 'a'.repeat(64);
const TYPE = `${PACKAGE}::hummingbird_asset::RedeemRequestReceived`;
const id = (n: number) => '0x' + String(n).padStart(64, '0');

const Received = bcs.struct('RedeemRequestReceived', {
  redeem_request_id: bcs.Address, isd_as_id: bcs.u64(), buyer: bcs.Address, public_key: bcs.byteVector(),
  ingress_id: bcs.u32(), egress_id: bcs.u32(), bandwidth: bcs.u32(), start_time: bcs.u64(), exp_time: bcs.u64(),
  reclaimable_at_ms: bcs.u64(), accept_window_ms: bcs.u64(), accept_lock_ms: bcs.u64(),
});
/** A request whose assets the buyer can take back in `secsLeft` seconds. */
const request = (n: number, secsLeft: number, ia = AS) => Received.serialize({
  redeem_request_id: id(n), isd_as_id: ia, buyer: BUYER, public_key: [], ingress_id: 1, egress_id: 2, bandwidth: 1,
  start_time: 0, exp_time: 1, reclaimable_at_ms: Date.now() + secsLeft * 1000, accept_window_ms: 10_000, accept_lock_ms: 10_000,
}).toBytes();

/** A chain with the given indexed events, oldest first, and a stream the test feeds. */
function setup(indexed: Uint8Array[], { pageSize = 2, ended = [] as string[], ownIa = (): bigint | undefined => AS } = {}) {
  const reads: number[] = [];
  const graphql = {
    listEvents: async ({ before, order }: { before: string | null; order: string }) => {
      expect(order).toBe('descending');
      const end = before === null ? indexed.length : Number(before);
      const start = Math.max(0, end - pageSize);
      reads.push(end - start);
      return {
        events: indexed.slice(start, end).reverse().map(b => ({ eventType: TYPE, bcs: b })),
        hasNextPage: start > 0, endCursor: String(start), startCursor: String(end),
      };
    },
  };
  Object.assign(graphql, {
    getObjects: async ({ objectIds }: { objectIds: string[] }) =>
      ({ objects: objectIds.map(o => ended.includes(o) ? new Error('not found') : { objectId: o }) }),
  });
  const streams: { push: (events: Uint8Array[]) => void; fail: () => void }[] = [];
  const grpc = {
    subscriptionService: {
      subscribeCheckpoints: () => {
        const queue: (Uint8Array[] | Error)[] = [];
        let wake = () => {};
        streams.push({ push: (e) => { queue.push(e); wake(); }, fail: () => { queue.push(new Error('broken')); wake(); } });
        return {
          responses: (async function* () {
            for (;;) {
              const next = queue.shift();
              if (next instanceof Error) throw next;
              if (next) yield { checkpoint: { transactions: [{ events: { events: next.map(value => ({ eventType: TYPE, contents: { value } })) } }] } };
              else await new Promise<void>((resolve) => { wake = resolve; });
            }
          })(),
        };
      },
    },
  };
  const reported: string[] = [];
  const listener = new EventListener(graphql as any, grpc as any, PACKAGE, ownIa, (r) => reported.push(r.requestObjectId));
  return { listener, reported, reads, streams, indexed };
}

describe('EventListener', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('reports only open requests of this AS, oldest first, without reading the whole history', async () => {
    const old = Array.from({ length: 20 }, (_, i) => request(100 + i, -1000));
    const t = setup([...old, request(1, 5), request(2, 6, AS + 1n), request(3, 7)]);
    t.listener.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(t.reported).toEqual([id(1), id(3)]);
    expect(t.reads).toEqual([2, 2]);
    t.listener.stop();
  });

  it('skips requests that an earlier run already answered', async () => {
    const t = setup([request(1, 5), request(2, 6)], { ended: [id(1)] });
    t.listener.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(t.reported).toEqual([id(2)]);
    t.listener.stop();
  });

  it('reports requests once the AS has registered', async () => {
    let ia: bigint | undefined;
    const t = setup([], { ownIa: () => ia });
    t.listener.start();
    await vi.advanceTimersByTimeAsync(10);
    t.streams[0]!.push([request(1, 5)]);
    await vi.advanceTimersByTimeAsync(10);
    ia = AS;
    t.streams[0]!.push([request(2, 5)]);
    await vi.advanceTimersByTimeAsync(10);
    expect(t.reported).toEqual([id(2)]);
    t.listener.stop();
  });

  it('finds requests that the indexer learned about only after the stream had started', async () => {
    const t = setup([]);
    t.listener.start();
    await vi.advanceTimersByTimeAsync(10);
    t.streams[0]!.push([]);
    t.indexed.push(request(1, 8));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(t.reported).toEqual([id(1)]);
    t.listener.stop();
  });

  it('reports a request once, also after a reconnect', async () => {
    const t = setup([]);
    t.listener.start();
    const bytes = request(1, 10);
    t.indexed.push(bytes);
    t.streams[0]!.push([bytes]);
    await vi.advanceTimersByTimeAsync(10);
    t.streams[0]!.fail();
    await vi.advanceTimersByTimeAsync(2_100);
    expect(t.streams.length).toBe(2);
    expect(t.reported).toEqual([id(1)]);
    t.listener.stop();
  });

  it('reconnects quickly again once a connection worked', async () => {
    const t = setup([]);
    t.listener.start();
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(10);
      t.streams[i]!.push([]);
      await vi.advanceTimersByTimeAsync(10);
      t.streams[i]!.fail();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(t.streams.length).toBe(i + 2);
    }
    t.listener.stop();
  });
});
