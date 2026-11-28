// EGRESS-01 part c (with the API half of EGRESS-03): the HTTP surface for proxy
// routes, the rules that point work at them, the purpose registry and the resolve
// dry run. Plan: docs/plans/egress-routes-2026-11-28.md ("API", "Refusals, in plain words").
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { app } from "@/app";
import { db } from "@/db";
import { egressRoutes as routeTable, egressRules as ruleTable } from "@/db/schema";
import { guardRequest } from "@/lib/requestGuard";
import { __resetEgressForTests } from "@/egress/store";

type Json = Record<string, any>;

const PASSWORD = "open-sesame";
/** Every response body this file read, so a leak anywhere in the file fails a check. */
const texts: string[] = [];

const send = async (method: string, path: string, body?: unknown): Promise<{ status: number; data: Json }> => {
  const res = await app.request(`/stack/v1/egress${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  texts.push(text);
  return { status: res.status, data: text === "" ? {} : (JSON.parse(text) as Json) };
};
const get = (path: string) => send("GET", path);
const post = (path: string, body?: unknown) => send("POST", path, body);
const put = (path: string, body?: unknown) => send("PUT", path, body);
const patch = (path: string, body?: unknown) => send("PATCH", path, body);
const del = (path: string) => send("DELETE", path);

const addRoute = (name: string, extra: Json = {}) =>
  post("/routes", { name, url: "http://192.0.2.10:8888", ...extra });
const errorOf = (res: { status: number; data: Json }): string => String(res.data.error ?? "");
const ruleKeys = (data: Json): string[] => (data.rules as Json[]).map((rule) =>
  rule.match.kind === "default" ? "default"
    : rule.match.kind === "purpose" ? `purpose:${rule.match.purpose}` : `host:${rule.match.pattern}`);

beforeEach(() => { db.delete(ruleTable).run(); db.delete(routeTable).run(); __resetEgressForTests(); });
afterEach(() => { db.delete(ruleTable).run(); db.delete(routeTable).run(); __resetEgressForTests(); });

describe("egress routes over HTTP", () => {
  test("a route is created through the API and read back by name and by id", async () => {
    const made = await addRoute("vpn-1", { exit_hint: "US", login: { username: "sage", password: PASSWORD } });
    expect(made.status).toBe(201);
    expect(made.data).toMatchObject({ name: "vpn-1", kind: "http", url: "http://192.0.2.10:8888", has_login: true, has_status_key: false, exit_hint: "US", paused: false, state: "unknown" });
    expect(String(made.data.id).startsWith("route_")).toBe(true);
    const listed = await get("/routes");
    expect(listed.status).toBe(200);
    expect((listed.data.routes as Json[]).map((route) => route.id)).toEqual([made.data.id]);
    expect((await get("/routes/vpn-1")).data.name).toBe("vpn-1");
    expect((await get(`/routes/${String(made.data.id)}`)).data.name).toBe("vpn-1");
    expect((await get("/routes/vpn-9")).status).toBe(422);
    expect(errorOf(await get("/routes/vpn-9"))).toContain("No route is named vpn-9");
  });

  test("no reply holds the password, the status key or anything that looks like ciphertext", async () => {
    const made = await addRoute("vpn-1", { login: { username: "sage", password: PASSWORD }, status_url: "http://192.0.2.10:1053", status_key: "marlow-key-7" });
    expect(made.status).toBe(201);
    expect(made.data.has_login).toBe(true);
    expect(made.data.has_status_key).toBe(true);
    expect(JSON.stringify((await get("/routes")).data)).not.toContain(PASSWORD);
    const row = db.select().from(routeTable).all()[0]!;
    expect(row.loginCipher).not.toContain(PASSWORD);
    expect(row.statusKeyCipher).not.toContain("marlow-key-7");
  });

  test("a duplicate name and a socks5 address are refused in plain words at 422", async () => {
    expect((await addRoute("vpn-1")).status).toBe(201);
    const clash = await addRoute("vpn-1");
    expect(clash.status).toBe(422);
    expect(errorOf(clash)).toContain("A route named vpn-1 already exists.");
    const socks = await addRoute("vpn-2", { url: "socks5://192.0.2.10:1080" });
    expect(socks.status).toBe(422);
    expect(errorOf(socks)).toContain("Only HTTP proxies work today.");
    expect(await get("/routes").then((r) => (r.data.routes as Json[]).length)).toBe(1);
  });

  test("PATCH renames, pauses and clears the login; pause and resume have their own calls", async () => {
    const made = await addRoute("vpn-1", { login: { username: "sage", password: PASSWORD } });
    const id = String(made.data.id);
    const renamed = await patch("/routes/vpn-1", { name: "vpn-2" });
    expect(renamed.status).toBe(200);
    expect(renamed.data).toMatchObject({ id, name: "vpn-2" });
    expect((await patch("/routes/vpn-2", { name: "vpn-1" })).data.name).toBe("vpn-1");
    expect((await post("/routes/vpn-1/pause")).data.paused).toBe(true);
    expect((await get("/routes/vpn-1")).data.paused).toBe(true);
    expect((await post("/routes/vpn-1/resume")).data.paused).toBe(false);
    expect((await patch("/routes/vpn-1", { paused: true })).data.paused).toBe(true);
    expect((await patch("/routes/vpn-1", { paused: false })).data.paused).toBe(false);
    const cleared = await patch("/routes/vpn-1", { login: null });
    expect(cleared.status).toBe(200);
    expect(cleared.data.has_login).toBe(false);
    expect((await patch("/routes/vpn-1", { login: { username: " ", password: PASSWORD } })).status).toBe(422);
  });

  test("a rule blocks the delete; moving the rule to direct lets the route go", async () => {
    await addRoute("vpn-1");
    expect((await put("/rules", { match: { kind: "purpose", purpose: "search" }, route: "vpn-1" })).status).toBe(200);
    const blocked = await del("/routes/vpn-1");
    expect(blocked.status).toBe(409);
    expect(errorOf(blocked)).toContain("vpn-1 is used by 1 rules.");
    expect(errorOf(blocked)).toContain("Move those rules to another route or to direct");
    expect((await put("/rules", { match: { kind: "purpose", purpose: "search" }, route: "direct" })).status).toBe(200);
    const gone = await del("/routes/vpn-1");
    expect(gone.status).toBe(200);
    expect(gone.data.ok).toBe(true);
    expect(await get("/routes").then((r) => r.data.routes)).toEqual([]);
  });

  test("PUT /rules stores a default, a purpose and a host rule; strict travels", async () => {
    const made = await addRoute("vpn-3");
    const id = String(made.data.id);
    expect((await put("/rules", { match: { kind: "default" }, route: "direct" })).status).toBe(200);
    expect((await put("/rules", { match: { kind: "purpose", purpose: "podcast.episode" }, route: "vpn-3", strict: true })).status).toBe(200);
    expect((await put("/rules", { match: { kind: "host", pattern: "*.example.com" }, route: id })).status).toBe(200);
    const listed = await get("/rules");
    expect(listed.status).toBe(200);
    expect(ruleKeys(listed.data)).toEqual(["default", "host:*.example.com", "purpose:podcast.episode"]);
    const stored = (listed.data.rules as Json[]).find((rule) => rule.match.kind === "purpose")!;
    expect(stored.route).toBe(id);
    expect(stored.strict).toBe(true);
    const badPurpose = await put("/rules", { match: { kind: "purpose", purpose: "daydreaming" }, route: "direct" });
    expect(badPurpose.status).toBe(422);
    expect(errorOf(badPurpose)).toContain("No purpose is named daydreaming.");
    const badHost = await put("/rules", { match: { kind: "host", pattern: "not a host" }, route: "direct" });
    expect(badHost.status).toBe(422);
    expect(errorOf(badHost)).toContain("That is not a usable host pattern");
    const badRoute = await put("/rules", { match: { kind: "purpose", purpose: "search" }, route: "vpn-9" });
    expect(badRoute.status).toBe(422);
    expect(errorOf(badRoute)).toContain("No route is named vpn-9");
  });

  test("the default rule cannot be deleted; a purpose rule can", async () => {
    expect((await put("/rules", { match: { kind: "default" }, route: "direct" })).status).toBe(200);
    expect((await put("/rules", { match: { kind: "purpose", purpose: "search" }, route: "direct" })).status).toBe(200);
    const refused = await del("/rules?match=default");
    expect(refused.status).toBe(409);
    expect(errorOf(refused)).toContain("The default rule cannot be deleted.");
    expect((await get("/rules")).data.rules).toHaveLength(2);
    expect((await del("/rules?match=purpose%3Asearch")).status).toBe(200);
    expect((await get("/rules")).data.rules).toHaveLength(1);
    const missingMatch = await del("/rules");
    expect(missingMatch.status).toBe(400);
    expect(errorOf(missingMatch).length).toBeGreaterThan(5);
  });

  test("GET /purposes gives the registry with labels, for a rule picker", async () => {
    const res = await get("/purposes");
    expect(res.status).toBe(200);
    const purposes = res.data.purposes as Json[];
    expect(purposes).toHaveLength(14);
    expect(purposes[0]).toEqual({ id: "search", label: "Web searches", routable: true });
    expect(purposes.map((purpose) => purpose.id)).toContain("browser.session");
  });

  test("resolve is a dry run: no address, no login, and the rule that chose it", async () => {
    const empty = await get("/resolve?purpose=search");
    expect(empty.status).toBe(200);
    expect(empty.data).toEqual({ route: "direct", rule: "default", state: "direct" });
    const made = await addRoute("vpn-1");
    const id = String(made.data.id);
    await put("/rules", { match: { kind: "purpose", purpose: "search" }, route: "vpn-1" });
    await put("/rules", { match: { kind: "host", pattern: "example.com" }, route: "direct" });
    expect((await get("/resolve?purpose=search")).data).toEqual({ route: "vpn-1", rule: "purpose", state: "unknown" });
    expect((await get("/resolve?purpose=search&host=example.com")).data).toEqual({ route: "direct", rule: "host", state: "direct" });
    expect((await get("/resolve?purpose=search&host=other.example&egress=direct")).data).toEqual({ route: "direct", rule: "call", state: "direct" });
    expect((await get(`/resolve?purpose=search&egress=${id}`)).data.route).toBe("vpn-1");
    await patch("/routes/vpn-1", { login: { username: "sage", password: PASSWORD } });
    const withLogin = await get("/resolve?purpose=search");
    expect(withLogin.data.route).toBe("vpn-1");
    expect(JSON.stringify(withLogin.data)).not.toContain(PASSWORD);
    expect(JSON.stringify(withLogin.data)).not.toContain("192.0.2.10");
  });

  test("resolve refuses what the door would refuse: a strict lock, a paused route, an unknown name, an unknown purpose", async () => {
    await addRoute("vpn-3");
    await put("/rules", { match: { kind: "purpose", purpose: "search" }, route: "vpn-3", strict: true });
    const locked = await get("/resolve?purpose=search&egress=direct");
    expect(locked.status).toBe(422);
    expect(errorOf(locked)).toContain("because that rule is strict");
    await post("/routes/vpn-3/pause");
    const paused = await get("/resolve?purpose=search");
    expect(paused.status).toBe(409);
    expect(errorOf(paused)).toContain("vpn-3 is paused");
    const unknown = await get("/resolve?purpose=page.fetch&egress=vpn-9");
    expect(unknown.status).toBe(422);
    expect(errorOf(unknown)).toContain("No route is named vpn-9");
    const badPurpose = await get("/resolve?purpose=daydreaming");
    expect(badPurpose.status).toBe(422);
    expect(errorOf(badPurpose)).toContain("No purpose is named daydreaming");
  });

  test("a path this mount does not have is a plain 404, like every other route", async () => {
    expect((await get("/purposes/all")).status).toBe(404);
  });

  test("a write without Home's token never reaches the route; a read does", () => {
    const unauthorised = guardRequest(new Request("http://127.0.0.1/stack/v1/egress/routes", {
      method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json" }, body: "{}",
    }));
    expect(unauthorised?.status).toBe(401);
    expect(guardRequest(new Request("http://127.0.0.1/stack/v1/egress/routes", { headers: { host: "127.0.0.1" } }))).toBeNull();
  });
});

describe("nothing about a login leaves the API", () => {
  test("no response this file read mentions the password, a pasted secret or a private key", () => {
    expect(texts.length).toBeGreaterThan(20);
    const all = JSON.stringify(texts);
    expect(all).not.toContain(PASSWORD);
    expect(all).not.toContain("marlow-key-7");
    expect(all).not.toContain("BEGIN");
  });
});
