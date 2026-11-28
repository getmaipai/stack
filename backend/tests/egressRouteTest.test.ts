// EGRESS-03: the route test. Four checks an admin can press, each answering in plain
// words, plus the honest state they leave behind and the HTTP call that runs them.
// Plan: docs/plans/egress-routes-2026-11-28.md ("The route test", "Honest state", "API").
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { app } from "@/app";
import { db } from "@/db";
import { egressRoutes as routeTable, egressRules as ruleTable } from "@/db/schema";
import { EgressError } from "@/egress/types";
import { createRoute, getRoute, __resetEgressForTests } from "@/egress/store";
import {
  proxyIsOnHomeNetwork,
  testRoute,
  type RouteTestCheck,
  type RouteTestResult,
} from "@/egress/routeTest";

const PASSWORD = "open-sesame";
const OPEN_PROXY_WARNING =
  "Anyone on your home network can use this proxy. Set a user name and password on it.";
const HOME_NETWORK_WARNING =
  "This proxy can reach your home network. On gluetun, remove the home network from FIREWALL_OUTBOUND_SUBNETS.";

interface Fake {
  server: ReturnType<typeof Bun.serve>;
  port: number;
  /** How many requests arrived. */
  hits: () => number;
  /** The last request's absolute path, or null when nothing arrived. */
  lastUrl: () => string | null;
  stop: () => void;
}

/** A fake HTTP proxy or origin, on a dead-simple handler. Copied from the door tests. */
async function serveFake(handler: (req: Request, url: URL) => Response | Promise<Response>): Promise<Fake> {
  let hits = 0;
  let lastUrl: string | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      hits += 1;
      lastUrl = req.url;
      return await handler(req, new URL(req.url));
    },
  });
  return {
    server,
    port: Number(server.port),
    hits: () => hits,
    lastUrl: () => lastUrl,
    stop: () => server.stop(true),
  };
}

/** One check out of a result, by id. Throws when the id is missing, so a typo fails loudly. */
function only(result: RouteTestResult, id: RouteTestCheck["id"]): RouteTestCheck {
  const found = result.checks.find((check) => check.id === id);
  if (found === undefined) throw new Error(`no check named ${id} in the result`);
  return found;
}

const fakes: Fake[] = [];
const keep = (fake: Fake): Fake => {
  fakes.push(fake);
  return fake;
};

const clear = () => {
  db.delete(ruleTable).run();
  db.delete(routeTable).run();
};

beforeEach(() => {
  __resetEgressForTests();
  clear();
});
afterEach(() => {
  while (fakes.length > 0) fakes.pop()!.stop();
  __resetEgressForTests();
  clear();
});

describe("testRoute, the proxy that does not answer", () => {
  test("a dead port fails the answers check in plain words and nothing past it is attempted", async () => {
    const started = await serveFake(() => new Response("was up"));
    const port = started.port;
    started.stop(); // nothing listens on this port now
    const site = keep(await serveFake(() => new Response("never reached")));
    createRoute({
      name: "vpn-1",
      url: `http://127.0.0.1:${port}`,
      login: { username: "sage", password: PASSWORD },
    });
    const result = await testRoute("vpn-1", { testUrl: `http://127.0.0.1:${site.port}/site`, allowPrivate: true });
    const answers = only(result, "answers");
    expect(answers.ok).toBe(false);
    expect(answers.message).toContain("vpn-1");
    expect(answers.message).toContain("did not answer within 5 seconds");
    expect(answers.message).not.toContain(PASSWORD);
    expect(answers.warning).toBeUndefined();
    // Nothing past check 1 left the house: the site never heard a thing, and no login was tried.
    expect(site.hits()).toBe(0);
    expect(only(result, "loads").ok).toBe(false);
    expect(only(result, "loads").message).toContain("Not attempted");
    expect(only(result, "needs_login").ok).toBe(false);
    expect(getRoute("vpn-1").state).toBe("down");
  });
});

describe("testRoute, the login the proxy will not take", () => {
  test("a wrong login fails the loads check in plain words and the state becomes needs_login", async () => {
    const proxy = keep(await serveFake(() => new Response(null, {
      status: 407,
      headers: { "proxy-authenticate": 'Basic realm="proxy"' },
    })));
    createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}`, login: { username: "sage", password: PASSWORD } });
    const result = await testRoute("vpn-1", { testUrl: "http://example.com/x", allowPrivate: true });
    expect(only(result, "answers").ok).toBe(true);
    const loads = only(result, "loads");
    expect(loads.ok).toBe(false);
    expect(loads.message).toContain("refused the login");
    expect(loads.message).toContain("vpn-1");
    expect(loads.message).not.toContain(PASSWORD);
    expect(getRoute("vpn-1").state).toBe("needs_login");
  });
});

describe("testRoute, the login check", () => {
  test("an open proxy passes the check with a warning to put a login on it", async () => {
    const proxy = keep(await serveFake(() => new Response("open to all")));
    createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}`, login: { username: "sage", password: PASSWORD } });
    const result = await testRoute("vpn-1", { testUrl: "http://example.com/x", allowPrivate: true });
    const needsLogin = only(result, "needs_login");
    expect(needsLogin.ok).toBe(true);
    expect(needsLogin.warning).toBe(OPEN_PROXY_WARNING);
    expect(needsLogin.message).toContain("even with no login sent");
  });

  test("a route with no stored login says there is nothing to compare", async () => {
    const proxy = keep(await serveFake(() => new Response("no login here")));
    createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}` });
    const result = await testRoute("vpn-1", { testUrl: "http://example.com/x", allowPrivate: true });
    const needsLogin = only(result, "needs_login");
    expect(needsLogin.ok).toBe(true);
    expect(needsLogin.message).toBe("No login is stored, so nothing to compare.");
    expect(needsLogin.warning).toBeUndefined();
  });
});

describe("testRoute, the home network check", () => {
  test("a proxy that answers a request for its own home address warns about the route back home", async () => {
    const proxy = keep(await serveFake(() => new Response("home again")));
    createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}` });
    const result = await testRoute("vpn-1", { testUrl: "http://example.com/x", allowPrivate: true });
    const home = only(result, "home_network");
    expect(home.ok).toBe(true);
    expect(home.warning).toBe(HOME_NETWORK_WARNING);
    expect(home.message).toContain("own home address answered through it");
    // The probe really went out: one trip for the site, one for the home address.
    expect(proxy.hits()).toBe(2);
    expect(proxy.lastUrl()).toBe(`http://127.0.0.1:${proxy.port}/`);
  });

  test("a proxy that does not answer that request says so without claiming proof", async () => {
    // The proxy carries sites out but refuses anything aimed back at this computer.
    const proxy = keep(await serveFake((req, url) =>
      url.hostname === "127.0.0.1"
        ? new Response(null, { status: 407, headers: { "proxy-authenticate": 'Basic realm="proxy"' } })
        : new Response("out and back"),
    ));
    createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}` });
    const result = await testRoute("vpn-1", { testUrl: "http://example.com/x", allowPrivate: true });
    expect(only(result, "loads").ok).toBe(true);
    const home = only(result, "home_network");
    expect(home.ok).toBe(true);
    expect(home.warning).toBeUndefined();
    expect(home.message).toBe("No home address answered. That is not proof the proxy cannot reach it.");
  });
});

describe("testRoute, a good proxy", () => {
  test("every check passes and the route state turns up", async () => {
    const proxy = keep(await serveFake(() => new Response("working")));
    createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}`, login: { username: "sage", password: PASSWORD } });
    const result = await testRoute("vpn-1", { testUrl: "http://example.com/x", allowPrivate: true });
    expect(result.route).toBe("vpn-1");
    expect(result.checks.map((check) => check.id)).toEqual(["answers", "loads", "needs_login", "home_network"]);
    for (const check of result.checks) {
      expect(check.ok).toBe(true);
      expect(check.message.length).toBeGreaterThan(0);
    }
    expect(getRoute("vpn-1").state).toBe("up");
  });

  test("the login never appears anywhere in the result", async () => {
    const proxy = keep(await serveFake(() => new Response("working")));
    createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}`, login: { username: "sage", password: PASSWORD } });
    const result = await testRoute("vpn-1", { testUrl: "http://example.com/x", allowPrivate: true });
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    expect(JSON.stringify(result)).not.toContain("sage:");
  });
});

describe("the route test over HTTP", () => {
  type Json = Record<string, any>;
  const post = async (path: string, body?: unknown): Promise<{ status: number; data: Json }> => {
    const res = await app.request(`/stack/v1/egress${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, data: text === "" ? {} : (JSON.parse(text) as Json) };
  };

  test("a private test_url is refused with private_target before the proxy is asked", async () => {
    const proxy = keep(await serveFake(() => new Response("late")));
    const made = createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}` });
    const refused = await post(`/routes/${made.id}/test`, { test_url: "http://192.168.1.10/x" });
    expect(refused.status).toBe(422);
    expect(String(refused.data.error)).toContain("inside the home network");
    expect(proxy.hits()).toBe(0);
    // The same call made in code names the refusal.
    let code = "";
    try {
      await testRoute(made.id, { testUrl: "http://192.168.1.10/x" });
    } catch (error) {
      code = error instanceof EgressError ? error.code : "";
    }
    expect(code).toBe("private_target");
  });

  test("with the fake proxy the call returns the four checks", async () => {
    const proxy = keep(await serveFake(() => new Response("working")));
    const made = createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}`, login: { username: "sage", password: PASSWORD } });
    const done = await post(`/routes/${made.id}/test`, { test_url: "http://example.com/x" });
    expect(done.status).toBe(200);
    expect(done.data.route).toBe("vpn-1");
    const checks = done.data.checks as Array<Json>;
    expect(checks.map((check) => check.id)).toEqual(["answers", "loads", "needs_login", "home_network"]);
    expect(JSON.stringify(done.data)).not.toContain(PASSWORD);
    expect(getRoute(made.id).state).toBe("up");
  });
});

describe("proxyIsOnHomeNetwork", () => {
  test("private, loopback and link-local addresses are home; a public address or name is not", () => {
    expect(proxyIsOnHomeNetwork("127.0.0.1")).toBe(true);
    expect(proxyIsOnHomeNetwork("192.168.1.20")).toBe(true);
    expect(proxyIsOnHomeNetwork("10.30.40.50")).toBe(true);
    expect(proxyIsOnHomeNetwork("172.20.0.9")).toBe(true);
    expect(proxyIsOnHomeNetwork("169.254.10.4")).toBe(true);
    expect(proxyIsOnHomeNetwork("::1")).toBe(true);
    expect(proxyIsOnHomeNetwork("fe80::42")).toBe(true);
    expect(proxyIsOnHomeNetwork("203.0.113.7")).toBe(false);
    expect(proxyIsOnHomeNetwork("198.51.100.4")).toBe(false);
    expect(proxyIsOnHomeNetwork("example.com")).toBe(false);
    expect(proxyIsOnHomeNetwork("proxy.example.com")).toBe(false);
  });

  test("a proxy off the home network skips the home network check instead of probing itself", async () => {
    // A real fake proxy cannot stand in here: it listens on 127.0.0.1, which counts as a
    // home address, so the skip is driven straight by the host the route points at. That
    // address is not listening either, so the answers check waits out its own deadline.
    createRoute({ name: "remote-1", url: "http://203.0.113.7:8888" });
    const result = await testRoute("remote-1", { testUrl: "http://example.com/x", allowPrivate: true });
    const home = only(result, "home_network");
    expect(home.ok).toBe(true);
    expect(home.warning).toBeUndefined();
    expect(home.message).toBe("Skipped: the proxy is not on a home network address.");
  }, 20_000);
});
