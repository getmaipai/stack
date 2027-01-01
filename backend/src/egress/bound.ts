// routedFetch: the door with one purpose tied to it, shaped like the global `fetch` so a
// call site that only accepts a fetcher (the Hugging Face hub library, an index check)
// keeps its signature. Direct mode still goes through the door, so a test that replaces
// `globalThis.fetch` sees the call.
// Plan: docs/plans/egress-routes-2026-11-28.md ("The door and the relay").
import * as door from "./door";
import type { EgressFetchOptions } from "./door";

/** A `fetch` whose calls all carry one purpose through the door. */
export type RoutedFetch = typeof fetch;

export interface RoutedFetchDefaults {
  /** The egress every call of this fetcher uses; it wins over one an `init` carries. */
  egress?: string;
  /** Allow a home-network or loopback destination. */
  allowPrivate?: boolean;
  background?: boolean;
}

/** The header set of a `Request` or an `init` as a plain record, so a hand-built `Headers`
 * object never reaches the door with a name in all-lower case (which Bun's fetch drops). */
function headerRecordOf(value: Headers | Record<string, string> | [string, string][]): Record<string, string> {
  const record: Record<string, string> = {};
  if (Array.isArray(value)) {
    for (const [name, entry] of value) record[name] = entry;
    return record;
  }
  if (value instanceof Headers) {
    for (const [name, entry] of value.entries()) record[name] = entry;
    return record;
  }
  for (const [name, entry] of Object.entries(value)) record[name] = entry;
  return record;
}

/**
 * A `fetch`-shaped function that sends every call through the door under `purpose`:
 * `{ ...init-derived options, ...defaults }`, so the bound defaults win last. A `Request`
 * gives url, method, headers, body and signal, and `init` overrides them. The door is
 * looked up at call time, never captured at import.
 */
export function routedFetch(purpose: string, defaults: RoutedFetchDefaults = {}): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : null;
    const url = request !== null ? request.url : String(input);
    const fromRequest: RequestInit = request === null
      ? {}
      : { method: request.method, headers: request.headers, body: request.body, signal: request.signal };
    const call: RequestInit = { ...fromRequest, ...(init ?? {}) };
    // The two door option names an `init` may carry besides the `RequestInit` ones.
    const extra = (init ?? {}) as { egress?: string; allowPrivate?: boolean; background?: boolean };
    const options: EgressFetchOptions = {
      ...(extra.egress === undefined ? {} : { egress: extra.egress }),
      ...(extra.allowPrivate === undefined ? {} : { allowPrivate: extra.allowPrivate }),
      ...(extra.background === undefined ? {} : { background: extra.background }),
      ...(call.method === undefined ? {} : { method: call.method }),
      ...(call.headers === undefined ? {} : { headers: headerRecordOf(call.headers as Headers | Record<string, string> | [string, string][]) }),
      ...(call.body === undefined ? {} : { body: call.body as string | null }),
      ...(call.signal === undefined || call.signal === null ? {} : { signal: call.signal }),
      ...defaults,
    };
    return door.egressFetch(purpose, url, options);
  }) as typeof fetch;
}
