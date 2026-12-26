// NOTIFY-01 S4: the senders. Request shapes, plain failure sentences, the HMAC vector,
// link-local refusal, fail-closed routes, a scripted SMTP conversation, and no secret in logs.
import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { StackNotifier } from "@maipai/spec/stack/ts/stack-notifier.js";
import type { Message } from "@/notify/engine";
import { makeSenders, signBody, testNotifier, type SmtpTransport } from "@/notify/senders";

const msg: Message = { title: "Chat is down", text: "The chat engine crashed.", kind: "open" };
function notifier(over: Partial<StackNotifier> & { kind: StackNotifier["kind"]; config: unknown }): StackNotifier {
  return { id: "ntf_test0001", name: "n", enabled: true, state: "active", short_messages: true, route: null, events: null, secret_set: true, last_used_at: null, last_error: null, created_at: "2026-12-01T00:00:00.000Z", ...over } as StackNotifier;
}
type Call = { url: string; init: { method: string; headers: Record<string, string>; body: string } };
function recorder(status = 200) {
  const calls: Call[] = [];
  return { calls, fetchImpl: async (url: string, init: Call["init"]) => { calls.push({ url, init }); return new Response("ok", { status }); } };
}
const sender = (kind: string, opts: Parameters<typeof makeSenders>[0]) => makeSenders(opts).find((s) => s.kind === kind)!;

test("telegram: request shape, 401 gives the BotFather fix, the token never reaches a log", async () => {
  const logged: string[] = [];
  const spy = console.log; console.log = (...a: unknown[]) => { logged.push(a.join(" ")); };
  try {
    const ok = recorder();
    const s = sender("telegram", { fetchImpl: ok.fetchImpl, secretOf: () => "TOKEN-XYZ" });
    expect(await s.send(notifier({ kind: "telegram", config: { chat_id: "42" } }), msg)).toEqual({ ok: true });
    expect(ok.calls[0]!.url).toBe("https://api.telegram.org/botTOKEN-XYZ/sendMessage");
    expect(JSON.parse(ok.calls[0]!.init.body)).toEqual({ chat_id: "42", text: "Chat is down\nThe chat engine crashed." });
    const bad = recorder(401);
    const refused = await sender("telegram", { fetchImpl: bad.fetchImpl, secretOf: () => "TOKEN-XYZ" }).send(notifier({ kind: "telegram", config: { chat_id: "42" } }), msg);
    expect(refused).toEqual({ ok: false, code: "telegram_token_rejected", why: "Telegram refused the bot token. Paste a new one from BotFather." });
  } finally { console.log = spy; }
  expect(logged.join("\n")).not.toContain("TOKEN-XYZ");
});

test("webhook: HMAC matches a known vector, link-local is refused, a 500 gives a sentence", async () => {
  expect(signBody("key", "The quick brown fox jumps over the lazy dog")).toBe("sha256=f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
  const r = recorder();
  const s = sender("webhook", { fetchImpl: r.fetchImpl, secretOf: () => "shh", now: () => new Date("2026-12-01T00:00:00Z"), stackName: () => "Test Stack" });
  expect(await s.send(notifier({ kind: "webhook", config: { url: "https://example.com/h" }, short_messages: false }), msg)).toEqual({ ok: true });
  const call = r.calls[0]!;
  expect(call.init.headers["X-Stack-Signature"]).toBe(`sha256=${createHmac("sha256", "shh").update(call.init.body).digest("hex")}`);
  expect(JSON.parse(call.init.body)).toMatchObject({ title: "Chat is down", text: "The chat engine crashed.", host: "Test Stack", at: "2026-12-01T00:00:00.000Z" });
  const link = await s.send(notifier({ kind: "webhook", config: { url: "http://169.254.169.254/latest" } }), msg);
  expect(link).toMatchObject({ ok: false, code: "link_local" });
  expect(r.calls.length).toBe(1);
  const down = await sender("webhook", { fetchImpl: recorder(500).fetchImpl, secretOf: () => null }).send(notifier({ kind: "webhook", config: { url: "https://example.com/h" } }), msg);
  expect(down).toMatchObject({ ok: false, code: "webhook_error" });
});

test("ntfy: headers and bearer token", async () => {
  const r = recorder();
  const s = sender("ntfy", { fetchImpl: r.fetchImpl, secretOf: () => "tk_abc" });
  expect(await s.send(notifier({ kind: "ntfy", config: { server: "https://ntfy.example.com/", topic: "home alerts" } }), msg)).toEqual({ ok: true });
  expect(r.calls[0]!.url).toBe("https://ntfy.example.com/home%20alerts");
  expect(r.calls[0]!.init.headers).toMatchObject({ Title: "Chat is down", Priority: "4", Authorization: "Bearer tk_abc" });
  expect(r.calls[0]!.init.body).toBe("The chat engine crashed.");
});

test("a route that is down fails closed: no direct fetch is made", async () => {
  const direct = recorder();
  const s = sender("webhook", { fetchImpl: direct.fetchImpl, secretOf: () => null, egressFetch: async () => { throw new Error("proxy refused"); } });
  const result = await s.send(notifier({ kind: "webhook", config: { url: "https://example.com/h" }, route: "vpn" }), msg);
  expect(result).toEqual({ ok: false, code: "route_down", why: "The network route vpn is down. Fix it on the Network page or send direct." });
  expect(direct.calls.length).toBe(0);
});

test("a timeout is a plain sentence", async () => {
  const s = sender("webhook", { timeoutMs: 20, secretOf: () => null, fetchImpl: (_u, init) => new Promise((_res, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason))) });
  expect(await s.send(notifier({ kind: "webhook", config: { url: "https://example.com/h" } }), msg)).toMatchObject({ ok: false, code: "timeout" });
});

function scripted(replies: string[], writes: string[], opts: { tls?: boolean } = {}): SmtpTransport {
  return {
    read: async () => replies.shift() ?? "421 gone",
    write: async (line) => { writes.push(line); },
    startTls: async () => { writes.push("<tls>"); },
    close: () => { writes.push("<close>"); },
  };
}
const emailNotifier = notifier({ kind: "email", config: { host: "mail.example.com", port: 587, from: "stack@example.com", to: "me@example.com", user: "stack" } });

test("email: STARTTLS, AUTH, one message, QUIT", async () => {
  const writes: string[] = [];
  const t = scripted(["220 hi", "250-mail\n250 STARTTLS", "220 go", "250 ok", "235 in", "250 ok", "250 ok", "354 data", "250 queued"], writes);
  const s = sender("email", { smtpConnect: async () => t, secretOf: () => "pw", stackName: () => "Test Stack", now: () => new Date("2026-12-01T00:00:00Z") });
  expect(await s.send(emailNotifier, msg)).toEqual({ ok: true });
  expect(writes[1]).toBe("STARTTLS");
  expect(writes[2]).toBe("<tls>");
  expect(writes[4]).toBe(`AUTH PLAIN ${Buffer.from("\0stack\0pw").toString("base64")}`);
  expect(writes.join("\n")).toContain("Subject: Chat is down");
  expect(writes.join("\n")).toContain("The chat engine crashed.");
  expect(writes.at(-2)).toBe("QUIT");
  expect(writes.at(-1)).toBe("<close>");
});

test("email: a server without TLS is refused before any password is sent", async () => {
  const writes: string[] = [];
  const t = scripted(["220 hi", "250 mail"], writes);
  const result = await sender("email", { smtpConnect: async () => t, secretOf: () => "pw" }).send(emailNotifier, msg);
  expect(result).toMatchObject({ ok: false, code: "email_no_tls" });
  expect(writes.some((w) => w.startsWith("AUTH"))).toBe(false);
});

test("email: a rejected login says what to fix; testNotifier says Test from the Stack", async () => {
  const t = scripted(["220 hi", "250-mail\n250 STARTTLS", "220 go", "250 ok", "535 bad"], []);
  const result = await sender("email", { smtpConnect: async () => t, secretOf: () => "pw" }).send(emailNotifier, msg);
  expect(result).toMatchObject({ ok: false, code: "email_refused" });
  const r = recorder();
  const senders = makeSenders({ fetchImpl: r.fetchImpl, secretOf: () => null });
  expect(await testNotifier(notifier({ kind: "webhook", config: { url: "https://example.com/h" } }), senders, "Test Stack")).toEqual({ ok: true });
  expect(JSON.parse(r.calls[0]!.init.body).title).toBe("Test from Test Stack");
});

test("email: a notifier with a route is refused and never connects directly", async () => {
  let connects = 0;
  const s = sender("email", { smtpConnect: async () => { connects++; return scripted([], []); }, secretOf: () => "pw" });
  const result = await s.send({ ...emailNotifier, route: "vpn" } as StackNotifier, msg);
  expect(result).toMatchObject({ ok: false, code: "route_unsupported" });
  expect(connects).toBe(0);
});

test("a routed notifier reaches the door under its own purpose and shows the door's reason", async () => {
  const direct = recorder();
  const s = sender("webhook", { fetchImpl: direct.fetchImpl, secretOf: () => null });
  const result = await s.send(notifier({ kind: "webhook", config: { url: "https://example.com/h" }, route: "no-such-route" }), msg);
  expect(result).toMatchObject({ ok: false, code: "route_down" });
  expect((result as { why: string }).why).not.toContain("purpose");
  expect((result as { why: string }).why).toContain("no-such-route");
  expect((result as { why: string }).why).not.toBe("The network route no-such-route is down. Fix it on the Network page or send direct.");
  expect(direct.calls.length).toBe(0);
});

test("webhook: retry keeps the message id", async () => {
  const r = recorder();
  const n = notifier({ kind: "webhook", config: { url: "https://example.com/h" } });
  const m: Message = { ...msg, id: "msg_fixed1" };
  let t = 0;
  const s = sender("webhook", { fetchImpl: r.fetchImpl, secretOf: () => null, now: () => new Date(Date.UTC(2026, 11, 1) + (t += 60_000)) });
  await s.send(n, m);
  await s.send(n, m);
  const ids = r.calls.map((c) => (JSON.parse(c.init.body) as { id: string }).id);
  expect(ids).toEqual(["msg_fixed1", "msg_fixed1"]);
});
