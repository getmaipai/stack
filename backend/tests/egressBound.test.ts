// EGRESS-02 (first half): routedFetch ties one purpose to the door and keeps the global
// `fetch` shape, so the model, engine, catalog and hub call sites route without knowing
// about routes. Direct mode still reaches a local origin and answers `direct`; a rule sends
// an index check to the route's proxy; a down route fails closed with nothing sent direct.
// Plan: docs/plans/egress-routes-2026-11-28.md ("What each call site becomes").
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { db } from "@/db";
import { egressRoutes as routeTable, egressRules as ruleTable } from "@/db/schema";
import { createRoute, putRule, __resetEgressForTests } from "@/egress/store";
import { routedFetch } from "@/egress/bound";
import type { EgressError } from "@/egress/types";
import { checkCatalog, __resetUpdatesForTests } from "@/updates/catalog";
import { fetchModelFile } from "@/lib/download";
import { __resetSettingsForTests, updateSettings } from "@/settings";

interface Fake {
  server: ReturnType<typeof Bun.serve>;
  port: number;
  /** How many requests arrived. */
  hits: () => number;
  /** The last request's URL, method and body text, or null when nothing arrived. */
  lastUrl: () => string | null;
  lastMethod: () => string | null;
  lastBody: () => Promise<string>;
  stop: () => void;
}

/** A fake HTTP proxy or origin on loopback. The handler sees the absolute-form URL a proxy gets. */
async function serveFake(
  handler: (req: Request) => Response | Promise<Response>,
  options: { idleTimeout?: number } = {},
): Promise<Fake> {
  let hits = 0;
  let lastUrl: string | null = null;
  let lastMethod: string | null = null;
  let lastBody = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    ...(options.idleTimeout === undefined ? {} : { idleTimeout: options.idleTimeout }),
    async fetch(req) {
      hits += 1;
      lastUrl = req.url;
      lastMethod = req.method;
      // Read a body only when there is one, so a proxied GET keeps its connection.
      lastBody = Number(req.headers.get("content-length") ?? 0) > 0 ? await req.clone().text().catch(() => "") : "";
      return await handler(req);
    },
  });
  return {
    server,
    port: Number(server.port),
    hits: () => hits,
    lastUrl: () => lastUrl,
    lastMethod: () => lastMethod,
    lastBody: async () => lastBody,
    stop: () => server.stop(true),
  };
}

const fakes: Fake[] = [];
const track = (fake: Fake): Fake => {
  fakes.push(fake);
  return fake;
};

beforeEach(() => {
  __resetEgressForTests();
  db.delete(ruleTable).run();
  db.delete(routeTable).run();
});
afterEach(() => {
  while (fakes.length > 0) fakes.pop()!.stop();
  __resetEgressForTests();
  db.delete(ruleTable).run();
  db.delete(routeTable).run();
  __resetUpdatesForTests();
  __resetSettingsForTests();
});

describe("routedFetch, direct", () => {
  test("a string, a URL and a Request with a body all reach a local origin, headed direct", async () => {
    const origin = track(await serveFake((req) => new Response(`saw ${req.method}`)));
    const call = routedFetch("file.download", { allowPrivate: true });
    const byString = await call(`http://127.0.0.1:${origin.port}/a`);
    expect(byString.headers.get("x-maipai-egress")).toBe("direct");
    expect(await byString.text()).toBe("saw GET");
    const byUrl = await call(new URL(`http://127.0.0.1:${origin.port}/b`));
    expect(byUrl.headers.get("x-maipai-egress")).toBe("direct");
    expect(await byUrl.text()).toBe("saw GET");
    const byRequest = await call(new Request(`http://127.0.0.1:${origin.port}/c`, { method: "POST", body: "sage-payload" }));
    expect(byRequest.headers.get("x-maipai-egress")).toBe("direct");
    expect(origin.hits()).toBe(3);
    expect(origin.lastUrl()).toContain("/c");
    expect(origin.lastMethod()).toBe("POST");
    expect(await origin.lastBody()).toBe("sage-payload");
  });

  test("the door is looked up at call time, so a replaced globalThis.fetch still sees the call", async () => {
    const real = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response("mocked");
    }, { preconnect: real.preconnect });
    try {
      const res = await routedFetch("file.download")("https://example.com/model.gguf");
      expect(await res.text()).toBe("mocked");
      expect(res.headers.get("x-maipai-egress")).toBe("direct");
      expect(seen).toEqual(["https://example.com/model.gguf"]);
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("call sites on the door", () => {
  test("checkCatalog with no fetcher of its own sends both index checks to the route's proxy", async () => {
    // The fake proxy answers but carries no TLS tunnel, so the check itself cannot finish;
    // what matters here is where the requests went: to the proxy, and never direct.
    const proxy = track(await serveFake(() => new Response(null, { status: 404 })));
    const direct = track(await serveFake(() => new Response("should never arrive")));
    const route = createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}` });
    putRule({ match: { kind: "purpose", purpose: "update.check" }, route: route.id, strict: false });
    updateSettings({ "stack.updates.enabled": true });
    let refused = "";
    try {
      await checkCatalog();
    } catch (error) {
      refused = (error as EgressError).code ?? "";
    }
    expect(refused).toBe("route_down");
    // The model index plus the door's one retry, all aimed at the proxy's CONNECT target.
    expect(proxy.hits()).toBe(2);
    expect(proxy.lastUrl()).toContain("github.com:443");
    expect(direct.hits()).toBe(0);
  });

  test("a down route makes fetchModelFile throw route_down and sends nothing direct", async () => {
    const gone = await serveFake(() => new Response("was up"));
    const deadPort = gone.port;
    gone.stop();
    const origin = track(await serveFake(() => new Response("should never arrive")));
    const route = createRoute({ name: "vpn-1", url: `http://127.0.0.1:${deadPort}` });
    putRule({ match: { kind: "purpose", purpose: "model.download" }, route: route.id, strict: false });
    let code = "";
    try {
      await fetchModelFile(`http://127.0.0.1:${origin.port}/weights.gguf`, {});
    } catch (error) {
      code = (error as EgressError).code ?? "";
    }
    expect(code).toBe("route_down");
    expect(origin.hits()).toBe(0);
  });

  test("a silent origin times out with the host named and no path in the text", async () => {
    const silent = track(await serveFake(() => new Promise<Response>(() => undefined), { idleTimeout: 60 }));
    let message = "";
    try {
      await fetchModelFile(`http://127.0.0.1:${silent.port}/deep/path/model.gguf`, {});
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(`No response from 127.0.0.1:${silent.port} for 30 s. Check the network and try again.`);
    expect(message).not.toContain("/deep/path");
  }, 40_000);
});
