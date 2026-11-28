// EGRESS-01d and the core of EGRESS-02: the door. egressFetch resolves a route, refuses
// private targets, follows redirects by hand, puts the stored login on the proxy hop and
// fails closed when the proxy itself does not answer. localFetch stays on this computer,
// and scrubProxyEnv takes stray proxy variables out of the environment by name.
// Plan: docs/plans/egress-routes-2026-11-28.md ("The door and the relay", "Security and privacy").
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { egressRoutes as routeTable, egressRules as ruleTable } from "@/db/schema";
import { EgressError } from "@/egress/types";
import {
  createRoute,
  getRoute,
  putRule,
  updateRoute,
  pauseRoute,
  setRouteState,
  __resetEgressForTests,
} from "@/egress/store";
import { egressFetch, localFetch, scrubProxyEnv } from "@/egress/door";

const PASSWORD = "open-sesame";

interface Fake {
  server: ReturnType<typeof Bun.serve>;
  port: number;
  /** How many requests arrived. */
  hits: () => number;
  /** The last request's absolute path, or null when nothing arrived. */
  lastUrl: () => string | null;
  /** The last `Proxy-Authorization` header seen, or null. */
  lastProxyAuth: () => string | null;
  /** The last `Authorization` header seen, or null. */
  lastAuthorization: () => string | null;
  stop: () => void;
}

/** A fake HTTP proxy or origin. The handler sees the absolute-form URL a proxy receives. */
async function serveFake(handler: (req: Request, url: URL) => Response | Promise<Response>): Promise<Fake> {
  let hits = 0;
  let lastUrl: string | null = null;
  let lastProxyAuth: string | null = null;
  let lastAuthorization: string | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      hits += 1;
      lastUrl = req.url;
      lastProxyAuth = req.headers.get("proxy-authorization");
      lastAuthorization = req.headers.get("authorization");
      return await handler(req, new URL(req.url));
    },
  });
  return {
    server,
    port: Number(server.port),
    hits: () => hits,
    lastUrl: () => lastUrl,
    lastProxyAuth: () => lastProxyAuth,
    lastAuthorization: () => lastAuthorization,
    stop: () => server.stop(true),
  };
}

/** Runs fn and returns the thrown EgressError, failing when nothing was thrown. */
async function refusal(fn: () => Promise<unknown>): Promise<EgressError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof EgressError) return error;
    throw error;
  }
  throw new Error("expected an EgressError refusal");
}

const clear = () => {
  db.delete(ruleTable).run();
  db.delete(routeTable).run();
};

const fakes: Fake[] = [];
let stoppedPorts: number[] = [];

beforeEach(() => {
  __resetEgressForTests();
  clear();
  stoppedPorts = [];
});
afterEach(() => {
  while (fakes.length > 0) fakes.pop()!.stop();
  __resetEgressForTests();
  clear();
});

describe("egressFetch, direct", () => {
  test("a direct fetch reaches a local origin and names direct in the header", async () => {
    const origin = await serveFake(() => new Response("hello", { headers: { "x-origin": "yes" } }));
    fakes.push(origin);
    const res = await egressFetch("file.download", `http://127.0.0.1:${origin.port}/x`, { allowPrivate: true });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-maipai-egress")).toBe("direct");
    expect(res.headers.get("x-origin")).toBe("yes");
    expect(await res.text()).toBe("hello");
    expect(origin.hits()).toBe(1);
  });

  test("an unknown purpose is refused before anything is sent", async () => {
    const error = await refusal(() => egressFetch("not.a.purpose", "http://example.com/"));
    expect(error.code).toBe("unknown_purpose");
  });
});

describe("egressFetch, through a route", () => {
  test("the proxy sees a correct basic Proxy-Authorization and the header names the route", async () => {
    const proxy = await serveFake(() => new Response("via proxy"));
    fakes.push(proxy);
    createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}`, login: { username: "sage", password: PASSWORD } });
    const res = await egressFetch("file.download", "http://example.com/x", { egress: "vpn-1" });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-maipai-egress")).toBe("vpn-1");
    expect(proxy.lastProxyAuth()).toBe(`Basic ${Buffer.from(`sage:${PASSWORD}`).toString("base64")}`);
    // The proxy received the absolute-form URL, so the destination was never contacted here.
    expect(proxy.lastUrl()).toBe("http://example.com/x");
  });

  test("a purpose rule routes one purpose and not another; a per-call egress beats it", async () => {
    const proxy = await serveFake(() => new Response("via proxy"));
    const origin = await serveFake(() => new Response("direct hello"));
    fakes.push(proxy, origin);
    const made = createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}` });
    putRule({ match: { kind: "purpose", purpose: "search" }, route: made.id, strict: false });
    const routed = await egressFetch("search", "http://example.com/x");
    expect(routed.headers.get("x-maipai-egress")).toBe("vpn-1");
    const unruled = await egressFetch("file.download", `http://127.0.0.1:${origin.port}/x`, { allowPrivate: true });
    expect(unruled.headers.get("x-maipai-egress")).toBe("direct");
    expect(origin.hits()).toBe(1);
    // The call's own egress overrides the purpose rule.
    const overridden = await egressFetch("search", `http://127.0.0.1:${origin.port}/y`, { egress: "direct", allowPrivate: true });
    expect(overridden.headers.get("x-maipai-egress")).toBe("direct");
    expect(origin.hits()).toBe(2);
    // And a per-call route id beats the rule too.
    const forced = await egressFetch("update.check", "http://example.com/y", { egress: made.id });
    expect(forced.headers.get("x-maipai-egress")).toBe("vpn-1");
  });

  test("a paused route and an unknown route are refused with nothing sent", async () => {
    const proxy = await serveFake(() => new Response("late"));
    fakes.push(proxy);
    const made = createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}` });
    pauseRoute(made.id);
    const paused = await refusal(() => egressFetch("file.download", "http://example.com/x", { egress: "vpn-1" }));
    expect(paused.code).toBe("route_paused");
    expect(paused.message).toContain("paused");
    const unknown = await refusal(() => egressFetch("file.download", "http://example.com/x", { egress: "vpn-9" }));
    expect(unknown.code).toBe("unknown_route");
    expect(unknown.message).toContain("vpn-9");
    expect(proxy.hits()).toBe(0);
  });

  test("a stopped proxy gives route_down, the state turns down after three failures, and nothing falls back to direct", async () => {
    const started = await serveFake(() => new Response("was up"));
    const port = started.port;
    started.stop();
    stoppedPorts.push(port);
    const origin = await serveFake(() => new Response("should never arrive"));
    fakes.push(origin);
    const made = createRoute({ name: "vpn-1", url: `http://127.0.0.1:${port}` });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const error = await refusal(() => egressFetch("file.download", `http://127.0.0.1:${origin.port}/x`, { egress: "vpn-1", allowPrivate: true }));
      expect(error.code).toBe("route_down");
      expect(error.message).toContain("vpn-1");
      expect(error.message).not.toContain("127.0.0.1");
      expect(getRoute(made.id).state).toBe(attempt === 3 ? "down" : "unknown");
    }
    // Fail closed: no direct fallback, so the local origin never heard a thing.
    expect(origin.hits()).toBe(0);
  });

  test("a success after three failures needs two successes before the route is up again", async () => {
    const proxy = await serveFake(() => new Response("working"));
    fakes.push(proxy);
    const made = createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}` });
    setRouteState(made.id, "down");
    await egressFetch("file.download", "http://example.com/x", { egress: "vpn-1" });
    expect(getRoute(made.id).state).toBe("down");
    await egressFetch("file.download", "http://example.com/y", { egress: "vpn-1" });
    expect(getRoute(made.id).state).toBe("up");
  });

  test("a 407 from the proxy gives route_login_refused and the state becomes needs_login", async () => {
    const proxy = await serveFake((req) =>
      req.headers.get("proxy-authorization") === null
        ? new Response(null, { status: 407, headers: { "proxy-authenticate": 'Basic realm="proxy"' } })
        : new Response("ok"),
    );
    fakes.push(proxy);
    const made = createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}` });
    // No login stored: the proxy answers 407 and keeps its own state.
    const missing = await refusal(() => egressFetch("file.download", "http://example.com/x", { egress: "vpn-1" }));
    expect(missing.code).toBe("route_login_refused");
    expect(missing.message).toContain("vpn-1");
    expect(missing.message).not.toContain("example.com");
    expect(getRoute(made.id).state).toBe("needs_login");
    // With a login stored, the same proxy lets the call through and sends the header.
    updateRoute(made.id, { login: { username: "sage", password: PASSWORD } });
    const withLogin = await egressFetch("file.download", "http://example.com/x", { egress: "vpn-1" });
    expect(withLogin.status).toBe(200);
    expect(proxy.lastProxyAuth()).toBe(`Basic ${Buffer.from(`sage:${PASSWORD}`).toString("base64")}`);
  });

  test("a private target is refused through a route before anything is sent", async () => {
    const proxy = await serveFake(() => new Response("late"));
    fakes.push(proxy);
    createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}` });
    const error = await refusal(() => egressFetch("file.download", "http://192.168.1.10/x", { egress: "vpn-1" }));
    expect(error.code).toBe("private_target");
    expect(proxy.hits()).toBe(0);
  });

  test("a redirect to a home-network address is refused as redirect_refused", async () => {
    const proxy = await serveFake((req) => {
      const url = new URL(req.url);
      if (url.pathname.includes("redirect")) return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } });
      return new Response("start");
    });
    fakes.push(proxy);
    createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}` });
    const error = await refusal(() =>
      egressFetch("file.download", "http://example.com/redirect", { egress: "vpn-1" }),
    );
    expect(error.code).toBe("redirect_refused");
    expect(error.message).toContain("redirected");
  });

  test("Authorization is dropped on a cross-host redirect and refused over plain http through a route", async () => {
    // Two local origins count as two hosts (the port changes), so a redirect between them
    // must not carry the credential onward.
    const second = await serveFake(() => new Response("arrived"));
    fakes.push(second);
    const first = await serveFake(() => new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${second.port}/z` } }));
    fakes.push(first);
    const res = await egressFetch("file.download", `http://127.0.0.1:${first.port}/a`, {
      allowPrivate: true,
      headers: { Authorization: "Bearer sage-secret" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-maipai-egress")).toBe("direct");
    expect(first.lastAuthorization()).toBe("Bearer sage-secret");
    expect(second.hits()).toBe(1);
    expect(second.lastAuthorization()).toBeNull();
    // Plain http through a route: sending a credential is refused outright.
    const proxy = await serveFake(() => new Response("late"));
    fakes.push(proxy);
    createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}` });
    const error = await refusal(() =>
      egressFetch("file.download", "http://example.com/b", { egress: "vpn-1", headers: { Authorization: "Bearer sage-secret" } }),
    );
    expect(error.code).toBe("invalid_route");
    expect(error.message).toContain("http");
    expect(error.message).not.toContain("sage-secret");
    expect(proxy.hits()).toBe(0);
  });

  test("maxRedirects stops a redirect loop", async () => {
    const proxy = await serveFake(() => new Response(null, { status: 302, headers: { location: "http://loop.example/next" } }));
    fakes.push(proxy);
    createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}` });
    const error = await refusal(() => egressFetch("file.download", "http://loop.example/start", { egress: "vpn-1", maxRedirects: 2 }));
    expect(error.code).toBe("redirect_refused");
    // The initial request plus the two redirects it followed, then the refusal.
    expect(proxy.hits()).toBe(3);
  });

  test("neither the error text nor any response header carries the login", async () => {
    const proxy = await serveFake((req) =>
      req.headers.get("proxy-authorization") === null
        ? new Response(null, { status: 407 })
        : new Response("ok", { headers: { "x-proxy-saw": String(req.headers.get("proxy-authorization")) } }),
    );
    fakes.push(proxy);
    createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}`, login: { username: "sage", password: PASSWORD } });
    createRoute({ name: "vpn-2", url: `http://127.0.0.1:${proxy.port}` });
    const res = await egressFetch("file.download", "http://example.com/x", { egress: "vpn-1" });
    for (const [name, value] of res.headers.entries()) {
      expect(`${name}: ${value}`).not.toContain(PASSWORD);
    }
    // A route whose proxy demands a login the record does not have: the refusal must not leak it either.
    const error = await refusal(() => egressFetch("file.download", "http://example.com/x", { egress: "vpn-2", headers: { "X-Probe": PASSWORD } }));
    expect(error.code).toBe("route_login_refused");
    expect(error.message).not.toContain(PASSWORD);
  });

  test("a destination 500 does not change the route state", async () => {
    const proxy = await serveFake(() => new Response("site broke", { status: 500 }));
    fakes.push(proxy);
    const made = createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}` });
    const res = await egressFetch("file.download", "http://example.com/x", { egress: "vpn-1" });
    expect(res.status).toBe(500);
    expect(getRoute(made.id).state).toBe("up");
  });
});

describe("localFetch", () => {
  test("loopback hosts and an extraHosts entry are allowed; example.com is refused", async () => {
    const origin = await serveFake(() => new Response("home"));
    fakes.push(origin);
    const base = `http://127.0.0.1:${origin.port}/x`;
    const local = await localFetch(base);
    expect(local.status).toBe(200);
    expect(local.headers.get("x-maipai-egress")).toBeNull();
    const byName = await localFetch(`http://localhost:${origin.port}/x`);
    expect(byName.status).toBe(200);
    // An extraHosts entry passes the allow-list; the name itself need not resolve here,
    // so a network failure (not the localFetch refusal) is the expected outcome.
    let attempted = false;
    try {
      await localFetch("http://engine.internal:9000/x", { extraHosts: ["engine.internal"] });
      attempted = true;
    } catch (error) {
      attempted = !String((error as Error).message).startsWith("localFetch");
    }
    expect(attempted).toBe(true);
    let threw = false;
    try {
      await localFetch("http://example.com/x");
    } catch (error) {
      threw = true;
      expect((error as Error).message).toBe(
        "localFetch only talks to this computer or a server you configured. Use egressFetch for the internet.",
      );
    }
    expect(threw).toBe(true);
    expect(origin.hits()).toBe(2);
  });
});

describe("scrubProxyEnv", () => {
  test("both letter cases are removed and only the names come back", () => {
    const env: Record<string, string> = {
      HTTP_PROXY: "http://192.0.2.9:1",
      http_proxy: "http://192.0.2.9:2",
      HTTPS_PROXY: "http://192.0.2.9:3",
      ALL_PROXY: "http://192.0.2.9:4",
      all_proxy: "http://192.0.2.9:5",
      NO_PROXY: "localhost",
      DDGS_PROXY: "http://192.0.2.9:6",
      KEEP_ME: "stays",
    };
    const removed = scrubProxyEnv(env);
    expect([...removed].sort()).toEqual(
      ["ALL_PROXY", "DDGS_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "all_proxy", "http_proxy"].sort(),
    );
    expect(removed).not.toContain("http://192.0.2.9:1");
    expect(env.HTTP_PROXY).toBeUndefined();
    expect(env.all_proxy).toBeUndefined();
    expect(env.KEEP_ME).toBe("stays");
  });
});
