// CODE-SANDBOX-02: the allowlist egress proxy for sandbox machines. No external network: upstreams are local servers on 127.0.0.1 spare
// ports, and the resolver and the connect step are injected, so "public" addresses (203.0.113.x) are mapped to those local servers.
import { afterEach, expect, test } from "bun:test";
import net from "node:net";
import { hostAllowed, normalizeAllowlist, refusalSentence, startSandboxProxy, type SandboxProxy } from "@/lib/sandboxEgressProxy";

const open: Array<{ close(): void }> = [];
afterEach(() => { for (const item of open.splice(0)) { try { item.close(); } catch { /* gone */ } } });

/** A tiny http upstream: records each request head it received and answers with `reply(head)`. */
async function upstream(reply: (head: string) => string): Promise<{ port: number; heads: string[] }> {
  const heads: string[] = [];
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      if (!buffer.includes("\r\n\r\n")) return;
      heads.push(buffer);
      socket.end(reply(buffer));
      buffer = "";
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  open.push(server);
  return { port: (server.address() as net.AddressInfo).port, heads };
}

/** A raw tcp exchange with the proxy: sends `payload`, collects everything until the proxy closes (or `until` shows up). */
function talk(port: number, payload: string, until?: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    let got = "";
    socket.on("data", (chunk) => { got += chunk.toString("latin1"); if (until && got.includes(until)) { socket.destroy(); resolve(got); } });
    socket.on("close", () => resolve(got));
    socket.on("error", () => resolve(got));
    socket.on("connect", () => socket.write(payload));
    setTimeout(() => { socket.destroy(); resolve(got); }, 4000);
  });
}

interface Rig { proxy: SandboxProxy; logs: string[]; connects: Array<{ ip: string; port: number }>; resolves: string[]; upstreamPort: () => number }
async function rig(hosts: string[], options: { map?: Record<string, string[]>; upstreamPort: number }): Promise<Rig> {
  const logs: string[] = []; const connects: Rig["connects"] = []; const resolves: string[] = [];
  const proxy = await startSandboxProxy({
    hostname: "127.0.0.1", port: 0, hosts, log: (line) => logs.push(line),
    resolve: async (host) => { resolves.push(host); return options.map?.[host] ?? ["203.0.113.5"]; },
    connect: async (ip, port) => { connects.push({ ip, port }); return net.connect(options.upstreamPort, "127.0.0.1"); },
  });
  open.push({ close: () => { void proxy.stop(); } });
  return { proxy, logs, connects, resolves, upstreamPort: () => options.upstreamPort };
}

test("the allowlist: exact names, www equivalence only, no wildcard, no address, no port, no scheme", () => {
  expect(normalizeAllowlist(["Example.com", "pypi.org", "example.com"])).toEqual({ ok: true, hosts: ["example.com", "pypi.org"] });
  for (const bad of ["*.example.com", ".example.com", "10.0.0.5", "203.0.113.5", "[::1]", "example.com:8080", "https://example.com", "example.com/path", "localhost", "printer.local", "user@example.com", ""]) {
    expect(normalizeAllowlist([bad]).ok).toBe(false);
  }
  expect(hostAllowed("example.com", ["example.com"])).toBe(true);
  expect(hostAllowed("www.example.com", ["example.com"])).toBe(true);
  expect(hostAllowed("example.com", ["www.example.com"])).toBe(true);
  expect(hostAllowed("EXAMPLE.com.", ["example.com"])).toBe(true);
  expect(hostAllowed("api.example.com", ["example.com"])).toBe(false);
  expect(hostAllowed("evilexample.com", ["example.com"])).toBe(false);
  expect(hostAllowed("example.com.evil.org", ["example.com"])).toBe(false);
  expect(hostAllowed("www.www.example.com", ["example.com"])).toBe(false);
  expect(hostAllowed("example.com", [])).toBe(false);
});

test("an unlisted host is refused with one plain sentence naming the host and where to allow it; nothing is connected", async () => {
  const up = await upstream(() => "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
  const r = await rig(["example.com"], { upstreamPort: up.port });
  const got = await talk(r.proxy.port, "GET http://example.org/x HTTP/1.1\r\nHost: example.org\r\n\r\n");
  expect(got.startsWith("HTTP/1.1 403")).toBe(true);
  expect(got).toContain("The sandbox may not reach example.org. An adult can allow it in Settings, Coding, Sites the coding helper may reach.");
  expect(refusalSentence("example.org")).toBe("The sandbox may not reach example.org. An adult can allow it in Settings, Coding, Sites the coding helper may reach.");
  expect(r.connects).toEqual([]);
  expect(r.resolves).toEqual([]);
});

test("a listed host is forwarded over http to the checked address, with proxy headers dropped and the connection closed", async () => {
  const up = await upstream(() => "HTTP/1.1 200 OK\r\ncontent-length: 5\r\nconnection: close\r\n\r\nhello");
  const r = await rig(["example.com"], { upstreamPort: up.port });
  const got = await talk(r.proxy.port, "GET http://www.example.com/a/b?token=zzz HTTP/1.1\r\nHost: www.example.com\r\nProxy-Authorization: Basic abc\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive\r\n\r\n");
  expect(got).toContain("200 OK");
  expect(got.endsWith("hello")).toBe(true);
  expect(r.connects).toEqual([{ ip: "203.0.113.5", port: 80 }]);
  const head = up.heads[0]!.toLowerCase();
  expect(head.startsWith("get /a/b?token=zzz http/1.1")).toBe(true);
  expect(head).not.toContain("proxy-");
  expect(head).toContain("connection: close");
});

test("https is a CONNECT tunnel checked by host and port; no interception, bytes pass untouched", async () => {
  const echo = net.createServer((s) => { s.on("data", (d) => s.write(Buffer.concat([Buffer.from("echo:"), Buffer.from(d)]))); s.on("error", () => undefined); });
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve)); open.push(echo);
  const r = await rig(["example.com"], { upstreamPort: (echo.address() as net.AddressInfo).port });
  const got = await talk(r.proxy.port, "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n", "200");
  expect(got).toContain("200");
  const second = await new Promise<string>((resolve) => {
    const s = net.connect(r.proxy.port, "127.0.0.1"); let text = "";
    s.on("data", (d) => { text += d.toString(); if (text.includes("echo:ping")) { s.destroy(); resolve(text); } });
    s.on("connect", () => s.write("CONNECT example.com:443 HTTP/1.1\r\n\r\n"));
    s.on("error", () => resolve(text));
    let sent = false; s.on("data", () => { if (!sent && text.includes("200")) { sent = true; s.write("ping"); } });
    setTimeout(() => { s.destroy(); resolve(text); }, 4000);
  });
  expect(second).toContain("echo:ping");
  expect(r.connects[0]).toEqual({ ip: "203.0.113.5", port: 443 });
});

test("CONNECT is refused for an unlisted host, for a port other than 80 and 443, and for an address", async () => {
  const up = await upstream(() => "x");
  const r = await rig(["example.com"], { upstreamPort: up.port });
  expect((await talk(r.proxy.port, "CONNECT evil.example.org:443 HTTP/1.1\r\n\r\n")).startsWith("HTTP/1.1 403")).toBe(true);
  expect(await talk(r.proxy.port, "CONNECT example.com:22 HTTP/1.1\r\n\r\n")).toContain("403");
  expect(await talk(r.proxy.port, "CONNECT example.com:8443 HTTP/1.1\r\n\r\n")).toContain("403");
  expect(await talk(r.proxy.port, "CONNECT 203.0.113.5:443 HTTP/1.1\r\n\r\n")).toContain("403");
  expect(await talk(r.proxy.port, "CONNECT [2001:db8::1]:443 HTTP/1.1\r\n\r\n")).toContain("403");
  expect(await talk(r.proxy.port, "GET http://203.0.113.5/ HTTP/1.1\r\nHost: 203.0.113.5\r\n\r\n")).toContain("403");
  expect(r.connects).toEqual([]);
});

const PRIVATE = ["10.0.0.5", "172.16.0.1", "172.31.255.1", "192.168.1.1", "127.0.0.1", "169.254.169.254", "169.254.0.1", "100.64.0.1", "0.0.0.0", "::1", "fc00::1", "fd12::1", "fe80::1", "::ffff:10.0.0.1", "::", "::ffff:169.254.169.254"];
test("a listed name that resolves to any private, loopback, link-local or metadata address is refused (every address is checked)", async () => {
  const up = await upstream(() => "x");
  for (const bad of PRIVATE) {
    const r = await rig(["example.com"], { upstreamPort: up.port, map: { "example.com": [bad] } });
    const got = await talk(r.proxy.port, "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n");
    expect(got.startsWith("HTTP/1.1 403")).toBe(true);
    expect(r.connects).toEqual([]);
    const tunnel = await talk(r.proxy.port, "CONNECT example.com:443 HTTP/1.1\r\n\r\n");
    expect(tunnel.startsWith("HTTP/1.1 403")).toBe(true);
    expect(r.connects).toEqual([]);
  }
  // One public and one private address together: the whole name is refused.
  const mixed = await rig(["example.com"], { upstreamPort: up.port, map: { "example.com": ["203.0.113.5", "10.0.0.5"] } });
  expect((await talk(mixed.proxy.port, "GET http://example.com/ HTTP/1.1\r\n\r\n")).startsWith("HTTP/1.1 403")).toBe(true);
  expect(mixed.connects).toEqual([]);
});

test("rebinding: each request resolves once, is checked, and connects to the very address that was checked", async () => {
  const up = await upstream(() => "HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
  const answers = [["203.0.113.7"], ["10.0.0.9"], ["203.0.113.8"]];
  const connects: string[] = []; let calls = 0;
  const proxy = await startSandboxProxy({
    hostname: "127.0.0.1", port: 0, hosts: ["example.com"], log: () => undefined,
    resolve: async () => answers[calls++]!,
    connect: async (ip) => { connects.push(ip); return net.connect(up.port, "127.0.0.1"); },
  });
  open.push({ close: () => { void proxy.stop(); } });
  const req = "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n";
  expect((await talk(proxy.port, req)).startsWith("HTTP/1.1 200")).toBe(true);
  expect((await talk(proxy.port, req)).startsWith("HTTP/1.1 403")).toBe(true);
  expect((await talk(proxy.port, req)).startsWith("HTTP/1.1 200")).toBe(true);
  expect(calls).toBe(3);
  expect(connects).toEqual(["203.0.113.7", "203.0.113.8"]);
});

test("a redirect to an unlisted host is stopped: the follow-up request is checked like any request", async () => {
  const up = await upstream((head) => head.startsWith("GET http") || head.startsWith("GET /start")
    ? "HTTP/1.1 302 Found\r\nlocation: http://other.example.net/landing\r\ncontent-length: 0\r\n\r\n" : "HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
  const r = await rig(["example.com"], { upstreamPort: up.port });
  const first = await talk(r.proxy.port, "GET http://example.com/start HTTP/1.1\r\nHost: example.com\r\n\r\n");
  expect(first).toContain("302 Found");
  const location = /location: (\S+)/i.exec(first)![1]!;
  const follow = await talk(r.proxy.port, `GET ${location} HTTP/1.1\r\nHost: other.example.net\r\n\r\n`);
  expect(follow.startsWith("HTTP/1.1 403")).toBe(true);
  expect(follow).toContain("other.example.net");
  expect(r.connects.length).toBe(1);
});

test("a request that does not name a site (not made through a proxy) is a plain 400; an oversized head is refused", async () => {
  const up = await upstream(() => "x");
  const r = await rig(["example.com"], { upstreamPort: up.port });
  expect((await talk(r.proxy.port, "GET /just/a/path HTTP/1.1\r\nHost: example.com\r\n\r\n")).startsWith("HTTP/1.1 400")).toBe(true);
  expect((await talk(r.proxy.port, `GET http://example.com/ HTTP/1.1\r\nX: ${"a".repeat(70_000)}\r\n\r\n`)).startsWith("HTTP/1.1 431")).toBe(true);
  expect((await talk(r.proxy.port, "GET ftp://example.com/ HTTP/1.1\r\n\r\n")).startsWith("HTTP/1.1 4")).toBe(true);
  expect((await talk(r.proxy.port, "GET http://user:pw@example.com/ HTTP/1.1\r\n\r\n")).startsWith("HTTP/1.1 4")).toBe(true);
  expect(r.connects).toEqual([]);
});

test("the log and the counts hold host names and numbers only: never a path, query, header or body", async () => {
  const up = await upstream(() => "HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
  const r = await rig(["example.com"], { upstreamPort: up.port });
  await talk(r.proxy.port, "GET http://example.com/secret/path?token=abc123 HTTP/1.1\r\nHost: example.com\r\nAuthorization: Bearer topsecret\r\n\r\n");
  await talk(r.proxy.port, "GET http://nope.example.org/private/thing?x=1 HTTP/1.1\r\nCookie: sid=9\r\n\r\n");
  const text = r.logs.join("\n");
  expect(text).toContain("example.com");
  expect(text).toContain("nope.example.org");
  for (const leak of ["secret", "token", "abc123", "topsecret", "private/thing", "sid=9", "x=1"]) expect(text).not.toContain(leak);
  expect(r.proxy.counts()).toEqual({ allowed: 1, refused: 1, hosts: { "example.com": { allowed: 1, refused: 0 }, "nope.example.org": { allowed: 0, refused: 1 } } });
});

test("a name that does not resolve is refused with a plain sentence, and a stopped proxy no longer answers", async () => {
  const up = await upstream(() => "x");
  const proxy = await startSandboxProxy({ hostname: "127.0.0.1", port: 0, hosts: ["example.com"], log: () => undefined, resolve: async () => { throw new Error("nxdomain"); }, connect: async () => net.connect(up.port, "127.0.0.1") });
  const got = await talk(proxy.port, "GET http://example.com/ HTTP/1.1\r\n\r\n");
  expect(got.startsWith("HTTP/1.1 502")).toBe(true);
  expect(got).toContain("example.com");
  const port = proxy.port;
  await proxy.stop();
  expect(await talk(port, "GET http://example.com/ HTTP/1.1\r\n\r\n")).toBe("");
});
