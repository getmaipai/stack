// The admin page's StackClient (src/stackClient.ts): each method is one /stack/v1 call with the session cookie and the CSRF header,
// a refusal keeps the Stack's own sentence and code, and the event feed is shared. fetch and EventSource are scripted; nothing leaves the test.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { StackClientError } from "@maipai/ui/src/stack/StackClient";
import { createStackClient } from "./stackClient";

interface Sent { method: string; path: string; headers: Record<string, string>; body: unknown; credentials?: string }
let sent: Sent[] = [];
let answer: (path: string, method: string) => { status: number; json: unknown } = () => ({ status: 200, json: { ok: true } });
const realFetch = globalThis.fetch;
const realSource = (globalThis as { EventSource?: unknown }).EventSource;

class FakeSource {
  static made: FakeSource[] = [];
  closed = false;
  onmessage: (() => void) | null = null;
  listeners = new Map<string, () => void>();
  constructor(readonly url: string) { FakeSource.made.push(this); }
  addEventListener(name: string, fn: () => void) { this.listeners.set(name, fn); }
  close() { this.closed = true; }
}

beforeEach(() => {
  sent = []; FakeSource.made = [];
  answer = () => ({ status: 200, json: { ok: true } });
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    sent.push({ method, path, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined, credentials: init.credentials });
    const a = answer(path, method);
    return new Response(JSON.stringify(a.json), { status: a.status });
  }) as unknown as typeof fetch;
  (globalThis as { EventSource?: unknown }).EventSource = FakeSource;
});
afterEach(() => { globalThis.fetch = realFetch; (globalThis as { EventSource?: unknown }).EventSource = realSource; });

test("a read is a GET of /stack/v1/choices with the session cookie and no CSRF header", async () => {
  answer = () => ({ status: 200, json: { categories: [] } });
  const view = await createStackClient().readChoices();
  expect(view).toEqual({ categories: [] } as never);
  expect(sent[0]).toMatchObject({ method: "GET", path: "/stack/v1/choices", credentials: "same-origin" });
  expect(sent[0]!.headers["x-stack-admin"]).toBeUndefined();
});

test("every write carries the CSRF header and goes to the route the page's call names", async () => {
  const client = createStackClient();
  await client.setRoleEnabled("chat", false);
  await client.setRolePriorities({ chat: 20, tts: 10 });
  await client.chooseModel("chat", "boost", { model: "m1", profile: "p64" });
  await client.setOrder("pictures", { order: ["a", "b"], off: ["c"] });
  await client.recommended(false);
  await client.installModel("part/with space");
  await client.removeModel("m1");
  await client.removeUnused({ ids: ["x"], tidy: false });
  await client.addModel({ source: "org/repo", tier: "standard", use: true });
  expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual([
    "PUT /stack/v1/settings", "PUT /stack/v1/settings", "PUT /stack/v1/choices/chat/boost", "PUT /stack/v1/choices/pictures/order", "POST /stack/v1/choices/recommended",
    "POST /stack/v1/parts/part%2Fwith%20space/install", "DELETE /stack/v1/parts/m1", "POST /stack/v1/choices/unused/remove", "POST /stack/v1/choices/add-model",
  ]);
  for (const s of sent) expect(s.headers["x-stack-admin"]).toBe("1");
  expect(sent[0]!.body).toEqual({ "stack.roles.chat.enabled": false });
  expect(sent[1]!.body).toEqual({ "stack.roles.chat.priority": 20, "stack.roles.tts.priority": 10 });
  expect(sent[2]!.body).toEqual({ model: "m1", profile: "p64" });
  expect(sent[4]!.body).toEqual({ dry_run: false });
  // The Stack's JSON validator answers 400 "Malformed JSON" to an empty body that claims to be JSON, so an install sends {}.
  expect(sent[5]!.body).toEqual({});
});

test("a dry run writes nothing, so the shell is not told to refresh; a real write is", async () => {
  let writes = 0;
  const client = createStackClient(() => { writes++; });
  await client.recommended(true);
  expect(sent[0]!.body).toEqual({ dry_run: true });
  expect(writes).toBe(0);
  await client.readUnused();
  expect(writes).toBe(0);
  await client.setRoleEnabled("stt", true);
  await client.recommended(false);
  expect(writes).toBe(2);
});

test("a refusal reaches the page as the Stack's own sentence and code", async () => {
  answer = () => ({ status: 409, json: { error: "That model does not fit in this computer's memory.", code: "does_not_fit" } });
  const error = await createStackClient().chooseModel("chat", "max", { model: "big" }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(StackClientError);
  expect((error as StackClientError).message).toBe("That model does not fit in this computer's memory.");
  expect((error as StackClientError).code).toBe("does_not_fit");
});

test("one event feed serves every listener and closes with the last one", async () => {
  const client = createStackClient();
  let a = 0; let b = 0;
  const stopA = client.subscribe!(() => { a++; });
  const stopB = client.subscribe!(() => { b++; });
  expect(FakeSource.made.length).toBe(1);
  expect(FakeSource.made[0]!.url).toBe("/stack/v1/events");
  FakeSource.made[0]!.listeners.get("model.installed")!();
  await new Promise((r) => setTimeout(r, 300));
  expect([a, b]).toEqual([1, 1]);
  client.changed();
  await new Promise((r) => setTimeout(r, 300));
  expect([a, b]).toEqual([2, 2]);
  stopA();
  expect(FakeSource.made[0]!.closed).toBe(false);
  stopB();
  expect(FakeSource.made[0]!.closed).toBe(true);
});

test("the egress methods are the /stack/v1/egress calls, writes carry the CSRF header, and a refusal keeps the Stack's sentence", async () => {
  const client = createStackClient();
  const egress = client.egress!;
  await egress.routes(); await egress.rules(); await egress.purposes();
  await egress.createRoute({ name: "vpn-1", url: "http://192.0.2.10:8888" });
  await egress.updateRoute("route_aaaa1111", { exit_hint: "US" });
  await egress.pauseRoute("route_aaaa1111"); await egress.resumeRoute("route_aaaa1111"); await egress.testRoute("route_aaaa1111");
  await egress.putRule({ match: { kind: "purpose", purpose: "search" }, route: "route_aaaa1111", strict: false });
  await egress.deleteRule("host:example.com");
  await egress.resolve({ purpose: "search", host: "example.com" });
  await egress.deleteRoute("route_aaaa1111");
  expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual([
    "GET /stack/v1/egress/routes", "GET /stack/v1/egress/rules", "GET /stack/v1/egress/purposes", "POST /stack/v1/egress/routes", "PATCH /stack/v1/egress/routes/route_aaaa1111",
    "POST /stack/v1/egress/routes/route_aaaa1111/pause", "POST /stack/v1/egress/routes/route_aaaa1111/resume", "POST /stack/v1/egress/routes/route_aaaa1111/test", "PUT /stack/v1/egress/rules",
    "DELETE /stack/v1/egress/rules?match=host%3Aexample.com", "GET /stack/v1/egress/resolve?purpose=search&host=example.com", "DELETE /stack/v1/egress/routes/route_aaaa1111",
  ]);
  expect(Object.keys(sent[0]!.headers)).not.toContain("x-stack-admin");
  expect(sent[3]!.headers["x-stack-admin"]).toBe("1");
  expect(sent[3]!.body).toEqual({ name: "vpn-1", url: "http://192.0.2.10:8888" });
  answer = () => ({ status: 409, json: { error: "vpn-1 is used by 3 rules. Move those rules to another route or to direct, then delete it.", code: "route_in_use" } });
  const refusal = await egress.deleteRoute("route_aaaa1111").catch((e: unknown) => e);
  expect(refusal).toBeInstanceOf(StackClientError);
  expect((refusal as StackClientError).message).toContain("used by 3 rules");
  expect((refusal as StackClientError).code).toBe("route_in_use");
});

test("the connections methods are the /stack/v1/connections calls", async () => {
  const c = createStackClient().connections!;
  await c.list(); await c.addMcp({ name: "files", endpoint: { type: "command", command: "files-server" } }); await c.pause("conn_mcp00001"); await c.resume("conn_mcp00001"); await c.test("conn_mcp00001"); await c.remove("conn_mcp00001");
  expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual([
    "GET /stack/v1/connections", "POST /stack/v1/connections", "POST /stack/v1/connections/conn_mcp00001/pause", "POST /stack/v1/connections/conn_mcp00001/resume",
    "POST /stack/v1/connections/conn_mcp00001/test", "DELETE /stack/v1/connections/conn_mcp00001",
  ]);
  expect(sent[1]!.body).toEqual({ name: "files", endpoint: { type: "command", command: "files-server" } });
});

test("the notifications methods are the /stack/v1/notify calls; an event switch is one settings PUT with the hyphen as an underscore", async () => {
  const c = createStackClient().notifications!;
  answer = (path) => ({ status: 200, json: path.endsWith("/catalog") ? { events: [{ id: "disk.full", group: "storage", level: "time_sensitive", template: "x", default_on: true, on: false }] } : path.endsWith("/inbox") ? { items: [] } : { ok: true, unread: 0, why: null } });
  await c.notifiers(); await c.add({ kind: "webhook", name: "hook", config: { url: "https://example.com/h" } }); await c.pause("ntf_a0000001"); await c.resume("ntf_a0000001");
  await c.test("ntf_a0000001"); await c.remove("ntf_a0000001"); await c.events(); await c.setEvent("network.route-down", false); await c.log!(); await c.inbox!(); await c.markRead!("nin_a0000001");
  expect(sent.map((x) => `${x.method} ${x.path}`)).toEqual([
    "GET /stack/v1/notify/notifiers", "POST /stack/v1/notify/notifiers", "PATCH /stack/v1/notify/notifiers/ntf_a0000001", "PATCH /stack/v1/notify/notifiers/ntf_a0000001",
    "POST /stack/v1/notify/notifiers/ntf_a0000001/test", "DELETE /stack/v1/notify/notifiers/ntf_a0000001", "GET /stack/v1/notify/catalog", "PUT /stack/v1/settings",
    "GET /stack/v1/notify/log?limit=100", "GET /stack/v1/notify/inbox", "GET /stack/v1/notify/inbox/summary", "POST /stack/v1/notify/inbox/read",
  ]);
  expect((await c.events()).events[0]!.enabled).toBe(false);
  expect(sent[2]!.body).toEqual({ enabled: false });
  expect(sent[7]!.body).toEqual({ "stack.notify.event.network.route_down": false });
});

test("saved sign-ins and downloads go to the browser routes; a file arrives as bytes with the Stack's name for it, and a refusal keeps the Stack's sentence", async () => {
  const client = createStackClient();
  await client.browser!.suggest!("s-1", "wiki pedia");
  await client.browser!.profiles!();
  await client.browser!.deleteProfile!("home accounts");
  await client.browser!.downloads!("s-1");
  expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual(["GET /stack/v1/browser/sessions/s-1/suggest?q=wiki%20pedia", "GET /stack/v1/browser/sessions/profiles", "DELETE /stack/v1/browser/sessions/profiles/home%20accounts", "GET /stack/v1/browser/sessions/s-1/downloads"]);
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response("bytes", { status: 200, headers: { "content-disposition": "attachment; filename=\"a b.pdf\"; filename*=UTF-8''a%20b.pdf" } })) as unknown as typeof fetch;
  const saved = await client.browser!.saveDownload!("s-1", "d-1");
  expect(saved.name).toBe("a b.pdf");
  expect(await saved.blob.text()).toBe("bytes");
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: "Only a person may copy a quarantined file out. Take over the session first." }), { status: 409 })) as unknown as typeof fetch;
  await expect(client.browser!.saveDownload!("s-1", "d-1")).rejects.toThrow("Only a person may copy");
  globalThis.fetch = real;
});

test("changing the admin password is one POST with the CSRF header, and a wrong current password keeps the Stack's sentence", async () => {
  await createStackClient().account!.changePassword("old-password", "new-password");
  expect(sent[0]).toMatchObject({ method: "POST", path: "/stack/v1/admin/password", body: { current: "old-password", new: "new-password" }, headers: { "x-stack-admin": "1" } });
  answer = () => ({ status: 401, json: { error: "The current password is wrong. Check it and try again.", code: "wrong_password" } });
  const refused = await createStackClient().account!.changePassword("bad", "new-password").catch((e) => e);
  expect(refused).toBeInstanceOf(StackClientError);
  expect(refused.code).toBe("wrong_password");
  expect(refused.message).toBe("The current password is wrong. Check it and try again.");
});

test("address suggestions with no session yet use the session-less route and can name a saved sign-in", async () => {
  const client = createStackClient();
  await client.browser!.suggest!(null, "you");
  await client.browser!.suggest!(null, "rec", "home accounts");
  await client.browser!.suggest!("s-1", "rec", "ignored");
  expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual([
    "GET /stack/v1/browser/sessions/suggest?q=you",
    "GET /stack/v1/browser/sessions/suggest?q=rec&profile=home%20accounts",
    "GET /stack/v1/browser/sessions/s-1/suggest?q=rec",
  ]);
});
