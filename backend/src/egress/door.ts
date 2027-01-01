// The door: egressFetch sends one call through the route the resolver picked and never
// falls back to a direct connection; localFetch talks only to this computer; scrubProxyEnv
// takes stray proxy variables out of an environment by name.
// Plan: docs/plans/egress-routes-2026-11-28.md ("The door and the relay", "Security and
// privacy", "Honest state"). Bun 1.4.3 honours fetch's `proxy` option for http proxies and
// refuses socks5, so a route's kind stays `http`.
import { checkRouteTarget, MAX_REDIRECTS, nextHop } from "./guard";
import { classifyHost } from "./serviceWall/hosts";
import { serviceWall, type Ticket } from "./serviceWall/wall";
import { resolveEgress } from "./resolve";
import {
  internalLogin,
  loadForResolve,
  noteProxyFailure,
  noteProxySuccess,
  setRouteState,
} from "./store";
import { DIRECT, egressError, EgressError, type EgressRoute } from "./types";
import { recordEgress } from "./usage";

/** The reply header naming the route that carried the call, like `x-maipai-engine`. */
const EGRESS_HEADER = "x-maipai-egress";
/** Dropped when a redirect changes host, and never sent over plain http through a route. */
const CREDENTIAL_HEADERS = ["authorization", "cookie"] as const;

export interface EgressFetchOptions {
  /** The call's own egress: a route name, a route id, or `direct`. */
  egress?: string;
  /** Allow a home-network or loopback destination (the guard would refuse it otherwise). */
  allowPrivate?: boolean;
  /** How many redirects to follow by hand. Default 5, the guard's own cap. */
  maxRedirects?: number;
  method?: string;
  headers?: Headers | Record<string, string> | [string, string][];
  body?: string | null;
  signal?: AbortSignal;
  background?: boolean;
  /** Return a redirect to the caller after the service wall has judged it. */
  manualRedirect?: boolean;
}

type ChosenRoute = "direct" | EgressRoute;

/** The route name for the reply header: the route's name, or `direct`. */
function routeName(route: ChosenRoute): string {
  return route === DIRECT ? DIRECT : route.name;
}

/**
 * Header names in their canonical spelling (`authorization` becomes `Authorization`).
 * Bun's fetch quietly drops a credential-looking header handed over in all-lower case,
 * so every request leaves with proper Header-Case names.
 */
function canonicalHeaderName(name: string): string {
  return name
    .split("-")
    .map((part) => (part === "" ? "" : part[0]!.toUpperCase() + part.slice(1)))
    .join("-");
}

/** A plain-object copy of the hop's headers, with the names in their canonical spelling. */
function headerRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  for (const [name, value] of headers.entries()) record[canonicalHeaderName(name)] = value;
  return record;
}

/** The proxy address with the stored login put in as userinfo. The login leaves nowhere else. */
function proxyUrl(routeUrl: string, login: { username: string; password: string } | null): string {
  if (login === null) return routeUrl;
  const url = new URL(routeUrl);
  const auth = `${encodeURIComponent(login.username)}:${encodeURIComponent(login.password)}`;
  return `${url.protocol}//${auth}@${url.host}`;
}

/** One HTTP trip, redirects aside. Through a route: count the proxy's own failures and answer with route_down. */
async function sendOnce(
  url: string,
  route: ChosenRoute,
  headers: Headers,
  opts: EgressFetchOptions,
  covered: boolean,
): Promise<Response> {
  // A fresh init for every fetch: fetch may consume or mutate the object it is handed.
  const freshInit = (): RequestInit & { proxy?: string } => ({
    redirect: "manual",
    headers: headerRecord(headers),
    ...(opts.method === undefined ? {} : { method: opts.method }),
    ...(opts.body === undefined ? {} : { body: opts.body }),
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
  });
  if (route === DIRECT) {
    // TODO(EGRESS-02): move to the shared guard's pinned fetch from @maipai/core once the pin moves past core-v0.1.0
    return await fetch(url, freshInit());
  }
  const proxy = proxyUrl(route.url, internalLogin(route.id));
  const wasAborted = (): boolean => opts.signal?.aborted ?? false;
  const attempt = async (): Promise<Response> => {
    // A fresh init every attempt: fetch may consume the object it is handed.
    const response = await fetch(url, { ...freshInit(), proxy });
    noteProxySuccess(route.id);
    return response;
  };
  try {
    return await attempt();
  } catch (error) {
    // A cancellation the caller asked for is not the route's fault.
    if (wasAborted()) throw error;
    // A covered service is never retried.
    if (covered) { noteProxyFailure(route.id); throw egressError("route_down", { name: route.name }); }
    // Retry once: a pooled connection may have gone stale since the last call. With the
    // proxy answering everything ourselves, a connection error can only be the proxy's.
    try {
      return await attempt();
    } catch (retryError) {
      if (wasAborted()) throw retryError;
      noteProxyFailure(route.id);
      throw egressError("route_down", { name: route.name });
    }
  }
}

/** Copy the reply so it carries the egress header, and keep its body readable. */
function releaseWithBody(response: Response, release: () => void): Response {
  if (response.body === null) { release(); return response; }
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) { release(); controller.close(); return; }
        controller.enqueue(next.value);
      } catch (error) { release(); controller.error(error); }
    },
    async cancel(reason) { release(); await reader.cancel(reason); },
  });
  return new Response(body, { status: response.status, headers: response.headers });
}

async function withEgressHeader(response: Response, name: string): Promise<Response> {
  const headers = new Headers();
  for (const [key, value] of response.headers.entries()) {
    if (key.toLowerCase() === "set-cookie") continue; // appended one at a time below
    headers.append(key, value);
  }
  for (const cookie of response.headers.getSetCookie()) headers.append("set-cookie", cookie);
  headers.set(EGRESS_HEADER, name);
  const status = response.status;
  if (response.body === null) return new Response(null, { status, headers });
  return new Response(response.body, { status, headers });
}

/**
 * Fetch `url` under the routing rules: resolve the route, refuse what route mode cannot
 * protect, follow redirects by hand, and fail closed when the proxy itself does not answer.
 */
export async function egressFetch(purpose: string, url: string, opts: EgressFetchOptions = {}): Promise<Response> {
  const allowPrivate = opts.allowPrivate ?? false;
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECTS;
  if (!allowPrivate) {
    const problem = checkRouteTarget(url);
    if (problem !== null) throw problem;
  }
  const headers = new Headers(opts.headers);
  let current = url;
  for (let hops = 0; ; hops += 1) {
    const target = new URL(current);
    const resolved = resolveEgress({
      ...(opts.egress === undefined ? {} : { call: opts.egress }),
      purpose,
      host: target.hostname,
      ...loadForResolve(),
    });
    const route = resolved.route;
    const routed = route !== DIRECT;
    const hasCredential = CREDENTIAL_HEADERS.some((name) => headers.has(name));
    if (routed && target.protocol === "http:" && hasCredential) {
      throw egressError("invalid_route", {
        message: "Authorization and Cookie do not go over plain http through a route. Use an https address, or drop the header.",
      });
    }
    // SERVICE-WALL-01: every hop to a covered service asks the wall first and tells it how the reply went.
    const ticket: Ticket | null = await serviceWall().begin({
      host: target.hostname,
      purpose,
      exit: route === DIRECT ? DIRECT : route.id,
      background: opts.background ?? true,
      ...(opts.signal === undefined ? {} : { signal: opts.signal }),
    });
    const covered = ticket !== null || classifyHost(target.hostname, purpose) !== null;
    let response: Response;
    try {
      response = await sendOnce(current, route, headers, opts, covered);
    } catch (error) {
      if (!opts.signal?.aborted && !(error instanceof EgressError)) ticket?.failed();
      ticket?.release();
      if (error instanceof EgressError && error.code === "route_down") recordEgress({ route: routeName(route), purpose, bytesIn: typeof opts.body === "string" ? new TextEncoder().encode(opts.body).byteLength : 0, failed: true });
      throw error;
    }
    if (route !== DIRECT && response.status === 407) {
      await response.body?.cancel().catch(() => undefined);
      ticket?.release();
      setRouteState(route.id, "needs_login");
      recordEgress({ route: routeName(route), purpose, bytesIn: typeof opts.body === "string" ? new TextEncoder().encode(opts.body).byteLength : 0, failed: true });
      throw egressError("route_login_refused", { name: routeName(route) });
    }
    const location = response.status >= 301 && response.status <= 308
      ? response.headers.get("location")
      : null;
    // A captcha or sign-in wall is never followed.
    if (ticket?.reply(response.status, current, location) && location !== null) {
      ticket.release();
      await response.body?.cancel().catch(() => undefined);
      throw egressError("service_stopped", { message: "The service asked for a person, so the Stack has stopped asking it. Wait a day." });
    }
    if (location !== null && opts.manualRedirect) {
      ticket?.release();
      const reply = await withEgressHeader(response, routeName(route));
      return reply;
    }
    if (location === null) {
      const bytesOut = Number(response.headers.get("content-length")) || 0;
      recordEgress({ route: routeName(route), purpose, bytesIn: typeof opts.body === "string" ? new TextEncoder().encode(opts.body).byteLength : 0, bytesOut });
      const reply = await withEgressHeader(response, routeName(route));
      return ticket === null ? reply : releaseWithBody(reply, ticket.release);
    }
    ticket?.release();
    // A hop: guard it, drop cross-host credentials, and close the redirect's body.
    if (hops >= maxRedirects) {
      await response.body?.cancel().catch(() => undefined);
      throw egressError("redirect_refused");
    }
    let next: string;
    if (allowPrivate) {
      try {
        next = new URL(location, current).href;
      } catch {
        await response.body?.cancel().catch(() => undefined);
        throw egressError("redirect_refused");
      }
    } else {
      const hop = nextHop(current, location, hops);
      if (hop instanceof EgressError) {
        await response.body?.cancel().catch(() => undefined);
        throw hop;
      }
      next = hop.url;
    }
    await response.body?.cancel().catch(() => undefined);
    // A different host (name and port together) loses the credentials for the next hop.
    if (new URL(next).host !== target.host) {
      for (const name of CREDENTIAL_HEADERS) headers.delete(name);
    }
    current = next;
  }
}

/** Hosts localFetch may reach besides the loopback names: nothing, unless configured. */
const LOOPBACK_HOSTS = ["127.0.0.1", "::1", "[::1]", "localhost"];
const LOCAL_FETCH_MESSAGE =
  "localFetch only talks to this computer or a server you configured. Use egressFetch for the internet.";

/** Fetch a loopback address (or one named in extraHosts) with no proxy involved. */
export async function localFetch(
  url: string,
  init?: RequestInit & { extraHosts?: string[] },
): Promise<Response> {
  const { extraHosts, ...request } = init ?? {};
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(LOCAL_FETCH_MESSAGE);
  }
  const host = parsed.hostname.toLowerCase();
  const allowed = LOOPBACK_HOSTS.includes(host)
    || (extraHosts ?? []).some((entry) => entry.trim().toLowerCase() === host);
  if (!allowed) throw new Error(LOCAL_FETCH_MESSAGE);
  // Never a proxy: a stray HTTP_PROXY must not reroute a call to this computer.
  return await fetch(url, { ...request, proxy: undefined });
}

const PROXY_ENV_NAMES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "DDGS_PROXY"];

/**
 * Delete the proxy variables from `env` (both letter cases) and return the names removed,
 * never the values. A stray variable would otherwise reroute every fetch in the process.
 */
export function scrubProxyEnv(env: Record<string, string | undefined> = process.env): string[] {
  const removed: string[] = [];
  for (const name of PROXY_ENV_NAMES) {
    for (const variant of [name, name.toLowerCase()]) {
      if (variant in env) {
        delete env[variant];
        removed.push(variant);
      }
    }
  }
  return removed;
}
