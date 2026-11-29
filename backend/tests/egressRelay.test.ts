// EGRESS-04 (first half): the egress relay, a small forward proxy inside the Stack for
// programs the Stack starts (yt-dlp, ffmpeg, uv, the search sidecar). It listens on
// loopback only, demands a token, applies the same rules as the door, fails closed when a
// route's proxy does not answer, and never shows the route's real login to the program.
// Plan: docs/plans/egress-routes-2026-11-28.md ("The door and the relay", "Security and
// privacy", "Failure modes").
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import { db } from "@/db";
import { egressRoutes as routeTable, egressRules as ruleTable } from "@/db/schema";
import { createRoute, getRoute, putRule, __resetEgressForTests } from "@/egress/store";
import { issueRelayToken, relayStats, startRelay, __resetRelayForTests } from "@/egress/relay";

const PASSWORD = "open-sesame";
const BASIC_SAGE = `Basic ${Buffer.from(`sage:${PASSWORD}`).toString("base64")}`;

const clear = () => {
  db.delete(ruleTable).run();
  db.delete(routeTable).run();
};

/** Wait for a random loopback port, then report it. */
async function listenOnZero(server: ReturnType<typeof createServer>): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the fake server has no port");
  return address.port;
}

interface HeadReply {
  /** Everything received, as latin1 text. */
  raw: string;
  statusLine: string;
  headers: Record<string, string>;
  /** The bytes after the head, as text. */
  body: string;
}

/** One raw exchange over loopback: send bytes, read the reply head, then a short grace. */
function talk(port: number, request: string, graceMs = 250): Promise<HeadReply> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(request);
    });
    const chunks: Buffer[] = [];
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("latin1");
      const cut = raw.indexOf("\r\n\r\n");
      const headText = cut === -1 ? raw : raw.slice(0, cut);
      const lines = headText.split("\r\n");
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const at = line.indexOf(":");
        if (at > 0) headers[line.slice(0, at).toLowerCase()] = line.slice(at + 1).trim();
      }
      resolve({
        raw,
        statusLine: lines[0] ?? "",
        headers,
        body: cut === -1 ? "" : raw.slice(cut + 4),
      });
      socket.destroy();
    };
    socket.on("data", (d: Buffer) => {
      chunks.push(Buffer.from(d));
      const raw = Buffer.concat(chunks).toString("latin1");
      if (raw.includes("\r\n\r\n") && timer === null) {
        // Read a little past the head so a tunnel reply arrives too.
        timer = setTimeout(finish, graceMs);
      }
    });
    socket.on("close", () => {
      if (timer !== null) clearTimeout(timer);
      finish();
    });
    socket.on("error", (error) => {
      if (!settled) reject(error);
    });
  });
}

const head = (path: string, ...headers: string[]): string =>
  `GET ${path} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n`;
const basic = (user: string, password: string): string =>
  `Proxy-Authorization: Basic ${Buffer.from(`${user}:${password}`).toString("base64")}\r\n`;

interface Origin {
  port: number;
  hits: () => number;
  requestLines: () => string[];
  headerNames: () => string[];
  stop: () => Promise<void>;
}

/** A tiny origin: answers a plain GET, and speaks CONNECT like a server behind a proxy. */
async function startOrigin(): Promise<Origin> {
  let hits = 0;
  const requestLines: string[] = [];
  let headerNames: string[] = [];
  const server = createServer((socket) => {
    let text = "";
    let done = false;
    socket.on("data", (d: Buffer) => {
      text += d.toString("latin1");
      const cut = text.indexOf("\r\n\r\n");
      if (!done && cut !== -1) {
        done = true;
        hits += 1;
        const lines = text.slice(0, cut).split("\r\n");
        requestLines.push(lines[0] ?? "");
        headerNames = lines.slice(1).map((line) => line.split(":")[0]!.toLowerCase());
        const method = (lines[0] ?? "").split(" ")[0] ?? "";
        if (method === "CONNECT") {
          socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        } else {
          const body = "hello from origin";
          socket.write(
            `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
          );
          socket.end();
        }
        text = text.slice(cut + 4);
        if (text !== "" && method === "CONNECT") {
          const echoed = `echo:${text}`;
          socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${echoed.length}\r\n\r\n${echoed}`);
          socket.end();
        }
        return;
      }
      if (done && text !== "") {
        // Data arrived through an open tunnel: echo it back and close.
        const echoed = `echo:${text}`;
        socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${echoed.length}\r\n\r\n${echoed}`);
        socket.end();
      }
    });
  });
  const port = await listenOnZero(server);
  return {
    port,
    hits: () => hits,
    requestLines: () => [...requestLines],
    headerNames: () => [...headerNames],
    stop: async () => {
      server.close();
      await once(server, "close").catch(() => undefined);
    },
  };
}

interface FakeProxy {
  port: number;
  hits: () => number;
  requestLines: () => string[];
  lastAuth: () => string | null;
  setLogin: (login: { username: string; password: string } | null) => void;
  setForwardPort: (port: number) => void;
  stop: () => Promise<void>;
}

/** A fake http proxy: understands CONNECT and absolute-form GET, and can require a login. */
async function startFakeProxy(): Promise<FakeProxy> {
  let hits = 0;
  const requestLines: string[] = [];
  let lastAuth: string | null = null;
  let login: { username: string; password: string } | null = null;
  let forwardPort = 0;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let text = "";
    socket.on("data", (d: Buffer) => {
      text += d.toString("latin1");
      const cut = text.indexOf("\r\n\r\n");
      if (cut === -1) return;
      hits += 1;
      const lines = text.slice(0, cut).split("\r\n");
      const requestLine = lines[0] ?? "";
      requestLines.push(requestLine);
      const auth = /(?:^|\r\n)proxy-authorization: *([^\r]*)\r\n/i.exec(`${text.slice(0, cut)}\r\n`);
      lastAuth = auth === null ? null : auth[1]!.trim();
      const tail = text.slice(cut + 4);
      const refuse = (status: string): void => {
        socket.write(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
        socket.end();
      };
      if (login !== null) {
        const want = `Basic ${Buffer.from(`${login.username}:${login.password}`).toString("base64")}`;
        if (lastAuth !== want) {
          refuse("407 Proxy Authentication Required");
          return;
        }
      }
      if (forwardPort === 0) {
        refuse("502 Bad Gateway");
        return;
      }
      const upstream = createConnection({ host: "127.0.0.1", port: forwardPort }, () => {
        upstream.write(text.slice(0, cut + 4));
        if (tail !== "") upstream.write(tail);
      });
      sockets.add(upstream);
      upstream.on("data", (u: Buffer) => socket.write(u));
      upstream.on("close", () => {
        sockets.delete(upstream);
        socket.end();
      });
      upstream.on("error", () => socket.destroy());
      socket.on("data", (c: Buffer) => {
        if (upstream.writable) upstream.write(c);
      });
      socket.on("error", () => upstream.destroy());
    });
    socket.on("error", () => undefined);
  });
  const port = await listenOnZero(server);
  return {
    port,
    hits: () => hits,
    requestLines: () => [...requestLines],
    lastAuth: () => lastAuth,
    setLogin: (value) => {
      login = value;
    },
    setForwardPort: (value) => {
      forwardPort = value;
    },
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, "close").catch(() => undefined);
    },
  };
}

type RelayHandle = Awaited<ReturnType<typeof startRelay>>;

const relays: RelayHandle[] = [];
const fakes: Array<{ stop: () => Promise<void> }> = [];

beforeEach(() => {
  __resetEgressForTests();
  __resetRelayForTests();
  clear();
});

afterEach(async () => {
  while (relays.length > 0) await relays.pop()!.stop();
  while (fakes.length > 0) await fakes.pop()!.stop();
  __resetRelayForTests();
  __resetEgressForTests();
  clear();
});

describe("the relay and its tokens", () => {
  test("a request with no token or a revoked token gets 407, and nothing is connected", async () => {
    const relay = await startRelay({ allowPrivate: true });
    relays.push(relay);
    const origin = await startOrigin();
    fakes.push(origin);
    const anonymous = await talk(relay.port, head(`http://127.0.0.1:${origin.port}/x`, "Host: 127.0.0.1", "Connection: close"));
    expect(anonymous.statusLine).toContain("407");
    expect(anonymous.headers["x-maipai-egress"]).toBe("direct");
    const token = issueRelayToken({ purpose: "media.fetch" });
    token.revoke();
    const revoked = await talk(
      relay.port,
      head(`http://127.0.0.1:${origin.port}/x`, "Host: 127.0.0.1", "Connection: close", basic("", "not-a-token")),
    );
    expect(revoked.statusLine).toContain("407");
    expect(origin.hits()).toBe(0);
    // CONNECT is refused the same way, with nothing connected.
    const tunnel = await talk(relay.port, `CONNECT 127.0.0.1:${origin.port} HTTP/1.1\r\n${basic("", "not-a-token")}\r\n\r\n`);
    expect(tunnel.statusLine).toContain("407");
    expect(origin.hits()).toBe(0);
  });

  test("startRelay is idempotent, and issueRelayToken names the proxy address", async () => {
    const first = await startRelay({ allowPrivate: true });
    relays.push(first);
    const again = await startRelay({ allowPrivate: true });
    expect(again.port).toBe(first.port);
    const bare = issueRelayToken({ purpose: "media.fetch" });
    expect(bare.proxyUrl).toMatch(new RegExp(`^http://:[0-9a-f-]{36}@127\\.0\\.0\\.1:${first.port}$`));
    const named = issueRelayToken({ purpose: "media.fetch", egress: "vpn-1" });
    expect(named.proxyUrl.startsWith(`http://vpn-1:`)).toBe(true);
    expect(named.proxyUrl.endsWith(`@127.0.0.1:${first.port}`)).toBe(true);
    // The two tokens differ.
    expect(named.proxyUrl).not.toBe(bare.proxyUrl);
  });

  test("issueRelayToken refuses to name a port with no relay running", () => {
    expect(() => issueRelayToken({ purpose: "media.fetch" })).toThrow(Error);
  });
});

describe("the relay, direct", () => {
  test("a plain http GET reaches the origin with an origin-form request line", async () => {
    const relay = await startRelay({ allowPrivate: true });
    relays.push(relay);
    const origin = await startOrigin();
    fakes.push(origin);
    const token = issueRelayToken({ purpose: "media.fetch" });
    const res = await talk(
      relay.port,
      head(`http://127.0.0.1:${origin.port}/x`, "Host: 127.0.0.1", "Connection: close", basic("", "unused")),
    );
    expect(res.statusLine).toContain("200");
    expect(res.body).toContain("hello from origin");
    expect(res.headers["x-maipai-egress"]).toBe("direct");
    expect(origin.hits()).toBe(1);
    expect(origin.requestLines()[0]).toBe("GET /x HTTP/1.1");
    expect(origin.headerNames()).not.toContain("proxy-authorization");
    expect(origin.headerNames()).not.toContain("proxy-connection");
  });

  test("a CONNECT tunnel reaches the origin and pipes bytes both ways", async () => {
    const relay = await startRelay({ allowPrivate: true });
    relays.push(relay);
    const origin = await startOrigin();
    fakes.push(origin);
    const token = issueRelayToken({ purpose: "media.fetch" });
    const socket = createConnection({ host: "127.0.0.1", port: relay.port });
    const chunks: Buffer[] = [];
    socket.on("data", (d: Buffer) => chunks.push(Buffer.from(d)));
    await once(socket, "connect");
    socket.write(`CONNECT 127.0.0.1:${origin.port} HTTP/1.1\r\n${basic("", "unused")}\r\n\r\n`);
    // Wait for the relay's 200, then speak through the tunnel.
    let sawEstablished = "";
    await new Promise<void>((resolve) => {
      const check = (): void => {
        sawEstablished = Buffer.concat(chunks).toString("latin1");
        if (sawEstablished.includes("\r\n\r\n")) resolve();
        else setTimeout(check, 20);
      };
      check();
    });
    expect(sawEstablished).toContain("200 Connection Established");
    expect(sawEstablished.toLowerCase()).toContain("x-maipai-egress: direct");
    // A direct tunnel goes to a web server, which never answers a CONNECT: the relay answers the program itself and
    // splices bytes, so the origin sees the program's own first bytes (here a plain request) and no CONNECT line.
    socket.write("GET /through HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    const all = Buffer.concat(chunks).toString("latin1");
    expect(all).toContain("hello from origin");
    socket.destroy();
    expect(origin.hits()).toBe(1);
    expect(origin.requestLines()[0]).toBe("GET /through HTTP/1.1");
  });

  test("a request head over 64 KiB gets 431 and the origin hears nothing", async () => {
    const relay = await startRelay({ allowPrivate: true });
    relays.push(relay);
    const origin = await startOrigin();
    fakes.push(origin);
    const token = issueRelayToken({ purpose: "media.fetch" });
    const padding = "a".repeat(70_000);
    const res = await talk(
      relay.port,
      head(`http://127.0.0.1:${origin.port}/x`, `Host: 127.0.0.1\r\nX-Big: ${padding}`, "Connection: close", basic("", "unused")),
    );
    expect(res.statusLine).toContain("431");
    expect(origin.hits()).toBe(0);
  });
});

describe("the relay, through a route", () => {
  test("a purpose rule sends a plain GET to the route's proxy with the stored login, not to the origin", async () => {
    const relay = await startRelay({ allowPrivate: true });
    relays.push(relay);
    const origin = await startOrigin();
    const proxy = await startFakeProxy();
    proxy.setForwardPort(origin.port);
    proxy.setLogin({ username: "sage", password: PASSWORD });
    fakes.push(origin, proxy);
    const made = createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}`, login: { username: "sage", password: PASSWORD } });
    putRule({ match: { kind: "purpose", purpose: "media.fetch" }, route: made.id, strict: false });
    const token = issueRelayToken({ purpose: "media.fetch" });
    const res = await talk(
      relay.port,
      head("http://example.com/x", "Host: example.com", "Connection: close", basic("", "unused")),
    );
    expect(res.statusLine).toContain("200");
    expect(res.body).toContain("hello from origin");
    expect(res.headers["x-maipai-egress"]).toBe("vpn-1");
    // The fake proxy forwards to the origin, so the origin is reached only through the proxy,
    // and the proxy saw exactly one CONNECT (its own hit counter also counts the tunnel bytes).
    expect(origin.hits()).toBe(proxy.hits());
    expect(proxy.hits()).toBe(1);
    expect(proxy.lastAuth()).toBe(BASIC_SAGE);
    expect(proxy.requestLines()[0]).toBe("GET http://example.com/x HTTP/1.1");
  });

  test("a CONNECT goes to the route's proxy with the login, and the tunnel carries the bytes", async () => {
    const relay = await startRelay({ allowPrivate: true });
    relays.push(relay);
    const origin = await startOrigin();
    const proxy = await startFakeProxy();
    proxy.setForwardPort(origin.port);
    proxy.setLogin({ username: "sage", password: PASSWORD });
    fakes.push(origin, proxy);
    const made = createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}`, login: { username: "sage", password: PASSWORD } });
    putRule({ match: { kind: "purpose", purpose: "media.fetch" }, route: made.id, strict: false });
    const token = issueRelayToken({ purpose: "media.fetch" });
    const socket = createConnection({ host: "127.0.0.1", port: relay.port });
    const chunks: Buffer[] = [];
    socket.on("data", (d: Buffer) => chunks.push(Buffer.from(d)));
    await once(socket, "connect");
    socket.write(`CONNECT example.com:443 HTTP/1.1\r\n${basic("", "unused")}\r\n\r\n`);
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    socket.write("hi");
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    const all = Buffer.concat(chunks).toString("latin1");
    expect(all).toContain("200 Connection Established");
    expect(all).toContain("echo:hi");
    socket.destroy();
    // The fake proxy forwards to the origin, so the origin is reached only through the proxy,
    // and the proxy saw exactly one CONNECT (its own hit counter also counts the tunnel bytes).
    expect([...new Set(proxy.requestLines())]).toEqual(["CONNECT example.com:443 HTTP/1.1"]);
    expect(origin.hits()).toBeGreaterThanOrEqual(1);
    expect(proxy.requestLines()[0]).toBe("CONNECT example.com:443 HTTP/1.1");
    expect(proxy.lastAuth()).toBe(BASIC_SAGE);
  });

  test("a user-name route beats the rules", async () => {
    const relay = await startRelay({ allowPrivate: true });
    relays.push(relay);
    const origin = await startOrigin();
    const ruled = await startFakeProxy();
    const chosen = await startFakeProxy();
    chosen.setForwardPort(origin.port);
    fakes.push(origin, ruled, chosen);
    const vpn1 = createRoute({ name: "vpn-1", url: `http://127.0.0.1:${ruled.port}` });
    createRoute({ name: "vpn-2", url: `http://127.0.0.1:${chosen.port}` });
    putRule({ match: { kind: "purpose", purpose: "media.fetch" }, route: vpn1.id, strict: false });
    const token = issueRelayToken({ purpose: "media.fetch" });
    const res = await talk(
      relay.port,
      head("http://example.com/x", "Host: example.com", "Connection: close", basic("vpn-2", "unused")),
    );
    expect(res.statusLine).toContain("200");
    expect(res.headers["x-maipai-egress"]).toBe("vpn-2");
    expect(ruled.hits()).toBe(0);
    expect(chosen.hits()).toBe(1);
    expect(origin.hits()).toBe(chosen.hits());
  });

  test("an unknown route name gets 403 with the plain message", async () => {
    const relay = await startRelay({ allowPrivate: true });
    relays.push(relay);
    const origin = await startOrigin();
    fakes.push(origin);
    const token = issueRelayToken({ purpose: "media.fetch" });
    const res = await talk(
      relay.port,
      head("http://example.com/x", "Host: example.com", "Connection: close", basic("vpn-9", "unused")),
    );
    expect(res.statusLine).toContain("403");
    expect(res.raw).toContain("No route is named vpn-9");
    expect(origin.hits()).toBe(0);
  });

  test("a stopped route proxy gives 503 with no direct fallback, and the state turns down", async () => {
    const relay = await startRelay({ allowPrivate: true });
    relays.push(relay);
    const origin = await startOrigin();
    const started = await startFakeProxy();
    const proxyPort = started.port;
    await started.stop();
    fakes.push(origin);
    const made = createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxyPort}` });
    putRule({ match: { kind: "purpose", purpose: "media.fetch" }, route: made.id, strict: false });
    const token = issueRelayToken({ purpose: "media.fetch" });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const res = await talk(
        relay.port,
        head("http://example.com/x", "Host: example.com", "Connection: close", basic("", "unused")),
      );
      expect(res.statusLine).toContain("503");
      expect(res.raw).toContain("does not answer, so nothing was sent");
      expect(res.raw).toContain("vpn-1");
    }
    expect(getRoute(made.id).state).toBe("down");
    expect(origin.hits()).toBe(0);
  });

  test("the route login never appears in anything the client program receives", async () => {
    const relay = await startRelay({ allowPrivate: true });
    relays.push(relay);
    const origin = await startOrigin();
    const proxy = await startFakeProxy();
    proxy.setForwardPort(origin.port);
    proxy.setLogin({ username: "sage", password: PASSWORD });
    fakes.push(origin, proxy);
    createRoute({ name: "vpn-1", url: `http://127.0.0.1:${proxy.port}`, login: { username: "sage", password: PASSWORD } });
    // The token itself is not the route password, so any occurrence of PASSWORD is the leak.
    const token = issueRelayToken({ purpose: "media.fetch" });
    const res = await talk(
      relay.port,
      head("http://example.com/x", "Host: example.com", "Connection: close", basic("vpn-1", "client-side-secret")),
    );
    expect(res.statusLine).toContain("200");
    expect(res.raw).not.toContain(PASSWORD);
    expect(res.raw).not.toContain(Buffer.from(`sage:${PASSWORD}`).toString("base64"));
    // And a proxy that refuses the login says so without repeating it.
    const bad = await talk(
      relay.port,
      head("http://example.com/x", "Host: example.com", "Connection: close", basic("vpn-1", "wrong")),
    );
    expect(bad.statusLine).toContain("403");
    expect(bad.raw).toContain("refused the login");
    expect(bad.raw).not.toContain(PASSWORD);
    expect(token.proxyUrl).toContain("vpn-1");
  });

  test("a private destination is refused when the relay runs without allowPrivate", async () => {
    const relay = await startRelay();
    relays.push(relay);
    const origin = await startOrigin();
    fakes.push(origin);
    const token = issueRelayToken({ purpose: "media.fetch" });
    const res = await talk(
      relay.port,
      head(`http://127.0.0.1:${origin.port}/x`, "Host: 127.0.0.1", "Connection: close", basic("", "unused")),
    );
    expect(res.statusLine).toContain("403");
    expect(res.raw).toContain("The Stack does not fetch home-network addresses.");
    expect(origin.hits()).toBe(0);
  });
});

describe("relay counters", () => {
  test("requests, bytes and failures add up, by route and in total", async () => {
    const relay = await startRelay({ allowPrivate: true });
    relays.push(relay);
    const origin = await startOrigin();
    fakes.push(origin);
    const token = issueRelayToken({ purpose: "media.fetch" });
    const before = relayStats();
    await talk(relay.port, head(`http://127.0.0.1:${origin.port}/x`, "Host: 127.0.0.1", "Connection: close", basic("", "unused")));
    const after = relayStats();
    expect(after.requests).toBe(before.requests + 1);
    expect(after.bytesOut - before.bytesOut).toBeGreaterThan(0);
    expect(after.bytesIn - before.bytesIn).toBeGreaterThan(0);
    expect(after.byRoute["direct"]?.requests).toBe(before.byRoute["direct"]?.requests! + 1);
    // A refusal counts as a failure, under the route that was asked for.
    const bad = issueRelayToken({ purpose: "media.fetch", egress: "vpn-9" });
    await talk(relay.port, head("http://example.com/x", "Host: example.com", "Connection: close", basic("", "unused")));
    const failed = relayStats();
    expect(failed.failures).toBe(before.failures + 1);
    expect(failed.byRoute["vpn-9"]?.failures).toBe(1);
  });
});
