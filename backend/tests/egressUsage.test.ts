import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { app } from "@/app";
import { createServer } from "node:net";
import { once } from "node:events";
import { db } from "@/db";
import { egressRoutes as routeTable, egressRules as ruleTable } from "@/db/schema";
import { egressFetch } from "@/egress/door";
import { __resetEgressForTests, createRoute } from "@/egress/store";
import { __resetUsageForTests, egressUsage, recordEgress } from "@/egress/usage";

const clear = () => { db.delete(ruleTable).run(); db.delete(routeTable).run(); };

async function loopbackServer(): Promise<{ port: number; close(): void }> {
  const server = createServer((socket) => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no loopback port");
  return { port: address.port, close: () => { server.close(); } };
}

async function serveProxy(): Promise<{ port: number; stop(): void }> {
  const started = await loopbackServer();
  return { port: started.port, stop: () => started.close() };
}

beforeEach(() => { clear(); __resetEgressForTests(); __resetUsageForTests(); });
afterEach(() => { clear(); __resetEgressForTests(); __resetUsageForTests(); });

describe("egress usage", () => {
  test("counts requests and content-length bytes through a fake loopback proxy", async () => {
    const proxy = await serveProxy();
    try {
      createRoute({ name: "usage-vpn", url: `http://127.0.0.1:${proxy.port}` });
      await egressFetch("search", "http://example.com/query?q=secret", { egress: "usage-vpn", method: "POST", body: "hello" });
      const usage = egressUsage();
      const today = new Date().toLocaleDateString("en-CA");
      expect(usage.days[today]).toBeDefined();
      expect(usage.days[today]?.["usage-vpn"]?.search).toMatchObject({ requests: 1, bytesIn: 5, bytesOut: 2, failures: 0 });
    } finally { proxy.stop(); }
  });

  test("counts a stopped proxy failure without recording host or path text", async () => {
    const proxy = await serveProxy();
    const port = proxy.port;
    proxy.stop();
    createRoute({ name: "usage-vpn", url: `http://127.0.0.1:${port}` });
    await expect(egressFetch("search", "http://example.com/private-path?token=secret", { egress: "usage-vpn" })).rejects.toMatchObject({ code: "route_down" });
    const serialized = JSON.stringify(egressUsage());
    expect(serialized).not.toContain("example.com");
    expect(serialized).not.toContain("private-path");
    expect(serialized).not.toContain("secret");
    const today = new Date().toLocaleDateString("en-CA");
    expect(egressUsage().days[today]?.["usage-vpn"]?.search).toMatchObject({ requests: 1, failures: 1 });
  });

  test("usage route returns the same recorded counts", async () => {
    const proxy = await serveProxy();
    try {
      createRoute({ name: "usage-vpn", url: `http://127.0.0.1:${proxy.port}` });
      await egressFetch("search", "http://example.com/", { egress: "usage-vpn" });
      const response = await app.request("/stack/v1/egress/usage");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(egressUsage());
    } finally { proxy.stop(); }
  });
});

describe("egress usage byte-only records", () => {
  test("countRequest false adds bytes without adding a request", () => {
    recordEgress({ route: "vpn", purpose: "relay", failed: false });
    recordEgress({ route: "vpn", purpose: "relay", bytesIn: 10, countRequest: false });
    recordEgress({ route: "vpn", purpose: "relay", bytesOut: 5, countRequest: false });
    expect(egressUsage().days[Object.keys(egressUsage().days)[0]!]!.vpn!.relay).toMatchObject({ requests: 1, bytesIn: 10, bytesOut: 5 });
  });
});
