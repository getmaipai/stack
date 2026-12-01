// ACTIVITY-02. Which program asked for a job, as a plain app name for the Activity page: "MaiPai Home", an app key's own name, "Podcast ads".
// Never a person (the Stack knows none). The request door stamps the source once; submitJob reads it, so no submit site names it by hand.
import { AsyncLocalStorage } from "node:async_hooks";
import type { MiddlewareHandler } from "hono";
import { HOME_TOKEN_HEADER, isHomeCaller } from "@/lib/adultView";

export const HOME_SOURCE = "MaiPai Home";
/** Home names the part of itself that asked (Podcasts, Films, Chat) in this header; the Stack takes it only with Home's token. */
export const HOME_FEATURE_HEADER = "x-maipai-feature";
export const PODCAST_ADS_SOURCE = "Podcast ads";

const store = new AsyncLocalStorage<string | null>();

/** The app a request came from: Home when it carries Home's token, an app key by the key's name, else unknown (null). */
export function sourceOfRequest(request: Request, header: (name: string) => string | undefined): string | null {
  const keyName = (request as unknown as { __stackAppKeyName?: unknown }).__stackAppKeyName;
  if (typeof keyName === "string" && keyName !== "") return keyName.slice(0, 80);
  if (header(HOME_TOKEN_HEADER) === undefined || !isHomeCaller(header)) return null;
  // A feature word is a plain label: letters, digits, spaces and a few marks, 40 characters at most; anything else is ignored, never stored.
  const feature = (header(HOME_FEATURE_HEADER) ?? "").trim();
  return /^[\p{L}\p{N} &'.-]{1,40}$/u.test(feature) ? `${HOME_SOURCE}: ${feature}` : HOME_SOURCE;
}

/** Runs the rest of the request with its source known to `currentJobSource`. */
export const jobSourceMiddleware: MiddlewareHandler = async (c, next) => {
  const source = sourceOfRequest(c.req.raw, (name) => c.req.header(name));
  await store.run(source, () => next());
};

export function currentJobSource(): string | null { return store.getStore() ?? null; }
/** Runs `fn` as work done for a named app (a watch's download is "Podcast ads", not whoever started the Stack). */
export function withJobSource<T>(source: string, fn: () => T): T { return store.run(source, fn); }
