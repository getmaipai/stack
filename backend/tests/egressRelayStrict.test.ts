// BROWSER-02: a browser session's relay token is strict. It is honoured only when the
// password comes back exactly as issued, and it is never the fallback for an unknown
// password (relay.ts falls back to the latest live token for programs that rewrite it).
import { afterEach, describe, expect, test } from "bun:test";
import { createConnection } from "node:net";
import { hostMatches, issueRelayToken, startRelay, startSessionListener, __resetRelayForTests } from "@/egress/relay";

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (stops.length > 0) await stops.pop()!();
  __resetRelayForTests();
});

function statusOf(port: number, password: string, host = "example.invalid"): Promise<string> {
  return new Promise((resolve) => {
    const auth = Buffer.from(`:${password}`).toString("base64");
    const socket = createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(`GET http://${host}/ HTTP/1.1\r\nHost: ${host}\r\nProxy-Authorization: Basic ${auth}\r\nConnection: close\r\n\r\n`);
    });
    let text = "";
    socket.on("data", (d: Buffer) => { text += d.toString("latin1"); });
    socket.on("close", () => resolve(text.split("\r\n")[0] ?? ""));
    setTimeout(() => socket.destroy(), 1500);
  });
}

describe("strict relay tokens", () => {
  test("an unknown password gets 407 when the only live token is strict", async () => {
    const relay = await startRelay({ allowPrivate: true });
    stops.push(relay.stop);
    issueRelayToken({ purpose: "browser", strict: true });
    expect(await statusOf(relay.port, "rewritten-by-a-program")).toContain("407");
  });

  test("an unknown password still falls back to a non-strict token, never to the strict one", async () => {
    const relay = await startRelay({ allowPrivate: true });
    stops.push(relay.stop);
    const loose = issueRelayToken({ purpose: "media.fetch" });
    issueRelayToken({ purpose: "browser", strict: true });
    const password = new URL(loose.proxyUrl).password;
    expect(password.length).toBeGreaterThan(0);
    // The non-strict token is exact; an unknown password must not land on the strict one.
    expect(await statusOf(relay.port, "rewritten")).not.toContain("407");
  });

  test("a session listener refuses a non-strict token and an unknown password", async () => {
    const relay = await startRelay({ allowPrivate: true });
    stops.push(relay.stop);
    const loose = issueRelayToken({ purpose: "media.fetch" });
    issueRelayToken({ purpose: "browser", strict: true });
    const session = await startSessionListener("127.0.0.1");
    stops.push(async () => session.stop());
    expect(session.port).not.toBe(relay.port);
    expect(await statusOf(session.port, new URL(loose.proxyUrl).password)).toContain("407");
    expect(await statusOf(session.port, "rewritten")).toContain("407");
  });

  test("hostMatches takes a name and its subdomains, not a lookalike", () => {
    expect(hostMatches("www.example.com", "example.com")).toBe(true);
    expect(hostMatches("EXAMPLE.com.", "example.com")).toBe(true);
    expect(hostMatches("badexample.com", "example.com")).toBe(false);
    expect(hostMatches("example.com", "")).toBe(false);
  });

  test("idn allow entry matches punycode host", () => {
    expect(hostMatches("xn--fsqu00a.example", "例子.example")).toBe(true);
    expect(hostMatches("www.xn--fsqu00a.example", "例子.example")).toBe(true);
    expect(hostMatches("例子.example", "xn--fsqu00a.example")).toBe(true);
    expect(hostMatches("xn--fsqu00a.example", "xn--fsqu00b.example")).toBe(false);
    expect(hostMatches("badxn--fsqu00a.example", "例子.example")).toBe(false);
  });

  test("site lists: deny wins, a non-empty allow list admits only what it names", async () => {
    const relay = await startRelay({ allowPrivate: true });
    stops.push(relay.stop);
    const session = await startSessionListener("127.0.0.1");
    stops.push(async () => session.stop());
    const token = issueRelayToken({ purpose: "browser", strict: true, allowHosts: ["example.com"], denyHosts: ["ads.example.com"] });
    const password = new URL(token.proxyUrl).password;
    expect(await statusOf(session.port, password, "ads.example.com")).toContain("403");
    expect(await statusOf(session.port, password, "other.example.org")).toContain("403");
  });

  test("a 407 asks for a Basic sign-in, which Chromium needs before it sends the token", async () => {
    const relay = await startRelay({ allowPrivate: true });
    stops.push(relay.stop);
    const text = await new Promise<string>((resolve) => {
      const socket = createConnection({ host: "127.0.0.1", port: relay.port }, () => socket.write("GET http://example.invalid/ HTTP/1.1\r\nHost: example.invalid\r\nConnection: close\r\n\r\n"));
      let got = ""; socket.on("data", (d: Buffer) => { got += d.toString("latin1"); }); socket.on("close", () => resolve(got));
      setTimeout(() => socket.destroy(), 1500);
    });
    expect(text).toContain("407");
    expect(text).toContain('Proxy-Authenticate: Basic realm="maipai-relay"');
  });
});
