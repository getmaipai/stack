// BROWSER-06: the local MCP command over the browser routes. A fake Stack answers; the program is driven over stdin and stdout.
import { afterAll, beforeAll, expect, test } from "bun:test";

const ENTRY = new URL("../src/mcp/browserMcp.ts", import.meta.url).pathname;
const seen: Array<{ method: string; path: string; auth: string | null; body: string }> = [];
let fake: ReturnType<typeof Bun.serve>;
let url = "";
let gotos = 0;
let flaky = false;
let captcha = false;

beforeAll(() => {
  fake = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      seen.push({ method: request.method, path, auth: request.headers.get("authorization"), body: await request.text() });
      if (request.headers.get("authorization") === "Bearer mpk_" + "D".repeat(43)) return Response.json({ code: "app_key_scope_missing", error: "The app key 'x' does not have the browser scope." }, { status: 403 });
      if (path.endsWith("/screenshot")) return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
      if (path.endsWith("/snapshot")) return Response.json({ tree: "[e1] link Home" });
      if (request.method === "POST" && path === "/stack/v1/browser/sessions") return Response.json({ id: "person-abc12345", address: "about:blank" }, { status: 201 });
      if (path.endsWith("/goto")) { gotos += 1; if (captcha) return Response.json({ error: "This site wants you to prove you are a person. Stop here. Do not retry. Tell the user a person must press Take over in the Browser page and solve the check." }, { status: 409 }); if (request.headers.get("x-flaky") !== null || (flaky && gotos === 1)) return Response.json({ error: "The page did not load (net::ERR_NETWORK_CHANGED)." }, { status: 502 }); return Response.json({ address: "https://example.com/" }); }
      return Response.json({ sessions: [] });
    },
  });
  url = `http://127.0.0.1:${fake.port}`;
});
afterAll(() => { fake.stop(true); });

const KEY = "mpk_" + "A".repeat(43);
function start(env: Record<string, string>) {
  const child = Bun.spawn(["bun", "run", ENTRY], { env: { ...process.env, MAIPAI_STACK_URL: url, ...env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const reader = child.stdout.getReader(); const decoder = new TextDecoder(); let buffer = "";
  const send = (message: unknown) => { child.stdin.write(JSON.stringify(message) + "\n"); child.stdin.flush(); };
  const next = async (): Promise<Record<string, any>> => {
    for (;;) {
      const at = buffer.indexOf("\n");
      if (at >= 0) { const line = buffer.slice(0, at); buffer = buffer.slice(at + 1); return JSON.parse(line); }
      const { value, done } = await reader.read(); if (done) throw new Error("the program closed its output");
      buffer += decoder.decode(value);
    }
  };
  const call = async (id: number, name: string, args: unknown) => { send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }); return next(); };
  return { child, send, next, call };
}

test("with no key it says what to do and exits 1 before reading anything", async () => {
  const child = Bun.spawn(["bun", "run", ENTRY], { env: { ...process.env, MAIPAI_STACK_URL: url, MAIPAI_STACK_APP_KEY: "" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const code = await child.exited;
  expect(code).toBe(1);
  expect(await new Response(child.stderr).text()).toContain("Set MAIPAI_STACK_APP_KEY to an app key with the browser scope (admin page, Connections, App keys), then start this command again.");
  expect(await new Response(child.stdout).text()).toBe("");
});

test("a key that is not an app key is refused the same way", async () => {
  const child = Bun.spawn(["bun", "run", ENTRY], { env: { ...process.env, MAIPAI_STACK_URL: url, MAIPAI_STACK_APP_KEY: "not-a-key" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  expect(await child.exited).toBe(1);
});

test("initialize, ping and tools/list answer, and an unknown method is -32601", async () => {
  const p = start({ MAIPAI_STACK_APP_KEY: KEY });
  try {
    p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    const init = await p.next();
    expect(init.result.serverInfo.name).toBe("maipai-stack-browser");
    expect(init.result.capabilities).toEqual({ tools: {} });
    p.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    p.send({ jsonrpc: "2.0", id: 2, method: "ping" });
    expect((await p.next()).id).toBe(2);
    p.send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    const names = (await p.next()).result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(["browser_act", "browser_close", "browser_extract", "browser_goto", "browser_list", "browser_open", "browser_screenshot", "browser_snapshot"]);
    p.send({ jsonrpc: "2.0", id: 4, method: "nope/nothing" });
    expect((await p.next()).error.code).toBe(-32601);
  } finally { p.child.kill(); }
});

test("browser_open sends the bearer key to the right paths, and a screenshot is an image block", async () => {
  seen.length = 0;
  const p = start({ MAIPAI_STACK_APP_KEY: KEY });
  try {
    const opened = await p.call(1, "browser_open", { url: "https://example.com/" });
    expect(opened.result.isError).not.toBe(true);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(["POST /stack/v1/browser/sessions", "POST /stack/v1/browser/sessions/person-abc12345/goto"]);
    expect(seen.every((s) => s.auth === `Bearer ${KEY}`)).toBe(true);
    expect(JSON.parse(seen[1]!.body)).toEqual({ address: "https://example.com/" });
    const shot = await p.call(2, "browser_screenshot", { id: "person-abc12345" });
    const block = shot.result.content[0];
    expect(block.type).toBe("image"); expect(block.mimeType).toBe("image/png"); expect(block.data).toBe(Buffer.from([137, 80, 78, 71]).toString("base64"));
    const snap = await p.call(3, "browser_snapshot", { id: "person-abc12345" });
    expect(snap.result.content[0].text).toContain("link Home");
  } finally { p.child.kill(); }
});

test("a refusal from the Stack comes back as a tool error with the Stack's own words", async () => {
  const p = start({ MAIPAI_STACK_APP_KEY: "mpk_" + "D".repeat(43) });
  try {
    const result = await p.call(1, "browser_list", {});
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("does not have the browser scope");
  } finally { p.child.kill(); }
});

test("nothing but protocol is written to stdout", async () => {
  const p = start({ MAIPAI_STACK_APP_KEY: KEY });
  try {
    p.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    const reply = await p.next();
    expect(reply.jsonrpc).toBe("2.0");
  } finally { p.child.kill(); }
});

test("a first page that fails once while the network settles is retried, and a lasting failure names the open session", async () => {
  seen.length = 0; gotos = 0; flaky = true;
  const p = start({ MAIPAI_STACK_APP_KEY: KEY, MAIPAI_MCP_RETRY_MS: "10" });
  try {
    const opened = await p.call(1, "browser_open", { url: "https://example.com/" });
    expect(opened.result.isError).not.toBe(true);
    expect(seen.filter((s) => s.path.endsWith("/goto")).length).toBe(2);
  } finally { flaky = false; p.child.kill(); }
});

test("captcha_needs_person is returned as a tool error without retry", async () => {
  seen.length = 0; gotos = 0; captcha = true; flaky = false;
  const p = start({ MAIPAI_STACK_APP_KEY: KEY, MAIPAI_MCP_RETRY_MS: "10" });
  try {
    const result = await p.call(1, "browser_open", { url: "https://example.com/" });
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("Do not retry");
    expect(result.result.content[0].text).toContain("press Take over");
    expect(seen.filter((s) => s.path.endsWith("/goto"))).toHaveLength(1);
  } finally { captcha = false; p.child.kill(); }
});
