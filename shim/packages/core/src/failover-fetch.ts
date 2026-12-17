import type { GraphQLEndpoint } from './config.js';

// How long an endpoint may take to answer before the next one is tried.
const ANSWER_TIMEOUT_MS = 10_000;
// How long to stay with another endpoint before trying the first one again. Switching back and
// forth would also read older state, because the endpoints don't index at the same speed.
const STAY_MS = 60_000;

/**
 * A fetch that ignores the URL it gets and sends the request to the first endpoint, or to the
 * next one if that fails. If all fail, the caller gets the result of the last one tried.
 *
 * Sending a request twice is safe: reads change nothing, and Sui executes a signed transaction
 * only once.
 */
export function failoverFetch(endpoints: GraphQLEndpoint[]): typeof fetch {
  let current = 0;
  let stayUntil = 0;

  return async (_url, init) => {
    if (performance.now() >= stayUntil) current = 0;
    const start = current;
    for (let i = 0; ; i++) {
      const index = (start + i) % endpoints.length;
      const last = i === endpoints.length - 1;
      let failure: string;
      try {
        const res = await send(endpoints[index]!, init, last ? undefined : ANSWER_TIMEOUT_MS);
        // 400 is about the query, which the other endpoints would refuse as well.
        const usable = res.ok || res.status === 400;
        if (usable && index !== current) {
          current = index;
          stayUntil = performance.now() + STAY_MS;
        }
        if (usable || last) return res;
        failure = `status ${res.status}`;
        void res.body?.cancel();
      } catch (err) {
        if (last || init?.signal?.aborted) throw err;
        failure = err instanceof Error ? err.message : String(err);
      }
      // Only the host, because some providers put the API key into the path.
      const next = endpoints[(index + 1) % endpoints.length]!;
      console.warn(`GraphQL endpoint ${new URL(endpoints[index]!.url).host} failed (${failure}), trying ${new URL(next.url).host}`);
    }
  };
}

async function send(endpoint: GraphQLEndpoint, init: RequestInit | undefined, timeoutMs?: number): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (endpoint.apiKey) headers.set(endpoint.apiKeyHeader, endpoint.apiKey);
  if (timeoutMs === undefined) return fetch(endpoint.url, { ...init, headers });

  // Not AbortSignal.timeout, which would also interrupt reading an answer that has started.
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error(`no answer within ${timeoutMs / 1000} s`)), timeoutMs);
  try {
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout.signal]) : timeout.signal;
    return await fetch(endpoint.url, { ...init, headers, signal });
  } finally {
    clearTimeout(timer);
  }
}
