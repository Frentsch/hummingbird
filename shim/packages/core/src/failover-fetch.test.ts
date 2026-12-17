import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failoverFetch } from './failover-fetch.js';

const A = { url: 'https://a.example/key-in-path', apiKey: 'secret', apiKeyHeader: 'x-token' };
const B = { url: 'https://b.example/graphql', apiKeyHeader: 'x-api-key' };

/** What each host answers: a status, an error to throw, or nothing at all. */
let answers: Record<string, number | Error | 'hang'>;
let requests: { host: string; headers: Headers }[];
let warn: ReturnType<typeof vi.spyOn>;

const call = (f: typeof fetch, init: RequestInit = {}) => f('https://ignored.example', { method: 'POST', ...init });
const hosts = () => requests.map(r => r.host);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  requests = [];
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const { host } = new URL(url);
    requests.push({ host, headers: init.headers as Headers });
    const answer = answers[host]!;
    if (answer === 'hang') {
      return new Promise((_, reject) => { init.signal!.addEventListener('abort', () => reject(init.signal!.reason)); });
    }
    if (answer instanceof Error) throw answer;
    return new Response(host, { status: answer });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('failoverFetch', () => {
  it('uses the first endpoint and its API key', async () => {
    answers = { 'a.example': 200, 'b.example': 200 };
    const f = failoverFetch([A, B]);
    await call(f, { headers: { 'content-type': 'application/json' } });
    await call(f);
    expect(hosts()).toEqual(['a.example', 'a.example']);
    expect(requests[0]!.headers.get('x-token')).toBe('secret');
    expect(requests[0]!.headers.get('content-type')).toBe('application/json');
  });

  it.each([429, 401, 503, new TypeError('fetch failed')])('tries the next endpoint after %s, without the key', async (failure) => {
    answers = { 'a.example': failure, 'b.example': 200 };
    expect(await (await call(failoverFetch([A, B]))).text()).toBe('b.example');
    expect([...requests[1]!.headers.values()]).not.toContain('secret');
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0])).not.toContain('key-in-path');
  });

  it('tries the next endpoint if the first does not answer', async () => {
    answers = { 'a.example': 'hang', 'b.example': 200 };
    const res = call(failoverFetch([A, B]));
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await res).status).toBe(200);
  });

  it('stays with the working endpoint for a minute', async () => {
    answers = { 'a.example': 503, 'b.example': 200 };
    const f = failoverFetch([A, B]);
    await call(f);
    answers['a.example'] = 200;
    await call(f);
    vi.advanceTimersByTime(60_000);
    await call(f);
    expect(hosts()).toEqual(['a.example', 'b.example', 'b.example', 'a.example']);
  });

  it('goes back to the first endpoint if the other one fails too', async () => {
    answers = { 'a.example': 503, 'b.example': 200 };
    const f = failoverFetch([A, B]);
    await call(f);
    answers = { 'a.example': 200, 'b.example': 503 };
    expect(await (await call(f)).text()).toBe('a.example');
  });

  it('does not repeat invalid queries or aborted requests', async () => {
    answers = { 'a.example': 400, 'b.example': 200 };
    const f = failoverFetch([A, B]);
    expect((await call(f)).status).toBe(400);

    answers['a.example'] = 'hang';
    const abort = new AbortController();
    const res = call(f, { signal: abort.signal });
    abort.abort(new Error('stopped'));
    await expect(res).rejects.toThrow('stopped');
    expect(hosts()).toEqual(['a.example', 'a.example']);
  });

  it('returns the last failure if all endpoints fail', async () => {
    answers = { 'a.example': new TypeError('fetch failed'), 'b.example': 429 };
    expect((await call(failoverFetch([A, B]))).status).toBe(429);
  });
});
