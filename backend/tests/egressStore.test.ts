// The egress store: routes and rules in stack.db, the login as ciphertext,
// and the default rule that keeps behaviour as it was before routes existed.
// Plan: docs/plans/egress-routes-2026-11-28.md ("Model", "Storage, migration and backup").
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { egressRoutes, egressRules } from "@/db/schema";
import { resolveEgress } from "@/egress/resolve";
import { EgressError } from "@/egress/types";
import {
  createRoute,
  deleteRule,
  deleteRoute,
  ensureDefaultRule,
  getRoute,
  internalLogin,
  listRoutes,
  listRules,
  loadForResolve,
  pauseRoute,
  putRule,
  resumeRoute,
  updateRoute,
  __resetEgressForTests,
} from "@/egress/store";

const clear = () => { db.delete(egressRules).run(); db.delete(egressRoutes).run(); };
beforeEach(() => { __resetEgressForTests(); clear(); });
afterEach(() => { __resetEgressForTests(); clear(); });

/** Runs fn and returns the thrown EgressError, failing when nothing was thrown. */
const refusal = (fn: () => unknown): EgressError => {
  try { fn(); } catch (error) {
    if (error instanceof EgressError) return error;
    throw error;
  }
  throw new Error("expected an EgressError refusal");
};

const rawLoginCipher = (id: string): string | null =>
  db.select({ loginCipher: egressRoutes.loginCipher }).from(egressRoutes)
    .where(eq(egressRoutes.id, id)).get()?.loginCipher ?? null;

describe("routes", () => {
  test("create, list, and get by id or by name", () => {
    const made = createRoute({ name: "vpn-1", url: "http://192.0.2.10:8888", exit_hint: "US" });
    expect(made.id).toMatch(/^route_[a-z0-9]{8}$/);
    expect(made).toMatchObject({
      name: "vpn-1", kind: "http", url: "http://192.0.2.10:8888", has_login: false,
      exit_hint: "US", paused: false, state: "unknown", state_since: null,
      has_status_key: false, provenance: "stack:admin",
    });
    expect(typeof made.created_at).toBe("string");
    expect(made.hlc.includes("stackegress")).toBe(true);
    expect(listRoutes().map((route) => route.id)).toEqual([made.id]);
    expect(getRoute(made.id).id).toBe(made.id);
    expect(getRoute("vpn-1").id).toBe(made.id);
  });

  test("a duplicate name, a bad name, socks5 and a login in the url are refused", () => {
    createRoute({ name: "vpn-1", url: "http://192.0.2.10:8888" });
    const duplicate = refusal(() => createRoute({ name: "vpn-1", url: "http://192.0.2.11:8888" }));
    expect(duplicate.code).toBe("invalid_route");
    expect(duplicate.message).toBe("A route named vpn-1 already exists. Pick another name.");
    for (const name of ["VPN-1", "vpn 1", "direct", "", "-vpn", "a".repeat(32)]) {
      expect(refusal(() => createRoute({ name, url: "http://192.0.2.12:8888" })).code).toBe("invalid_route");
    }
    const socks = refusal(() => createRoute({ name: "socks-1", url: "socks5://192.0.2.10:1080" }));
    expect(socks.code).toBe("unsupported_proxy");
    expect(socks.message).toContain("Only HTTP proxies work today");
    const inUrl = refusal(() => createRoute({ name: "user-1", url: "http://sage:hunter2@192.0.2.10:8888" }));
    expect(inUrl.code).toBe("invalid_route");
    expect(inUrl.message).toContain("not in the address");
    expect(listRoutes()).toHaveLength(1);
  });

  test("the login and the status key are stored as ciphertext and never returned", () => {
    const made = createRoute({
      name: "vpn-2", url: "http://192.0.2.10:8888",
      login: { username: "sage", password: "hunter2" },
      status_url: "http://192.0.2.10:8890/v1/publicip/ip", status_key: "gluetunkey",
    });
    const raw = rawLoginCipher(made.id);
    expect(raw).not.toBeNull();
    expect(raw).not.toContain("hunter2");
    expect(raw).not.toContain("sage");
    expect(JSON.stringify(made)).not.toContain("hunter2");
    expect(JSON.stringify(made)).not.toContain("sage");
    expect(JSON.stringify(made)).not.toContain("gluetunkey");
    expect(JSON.stringify(listRoutes())).not.toContain("hunter2");
    expect(JSON.stringify(listRoutes())).not.toContain("sage");
    expect(JSON.stringify(listRoutes())).not.toContain("gluetunkey");
    expect(made.has_login).toBe(true);
    expect(made.has_status_key).toBe(true);
    expect(internalLogin(made.id)).toEqual({ username: "sage", password: "hunter2" });
  });

  test("an update sets fields, a null login clears it", () => {
    const made = createRoute({ name: "vpn-3", url: "http://192.0.2.10:8888", login: { username: "sage", password: "hunter2" } });
    createRoute({ name: "other-1", url: "http://192.0.2.13:8888" });
    const renamed = updateRoute("vpn-3", { name: "vpn-4", url: "http://192.0.2.11:8888", exit_hint: "UK", status_url: "http://192.0.2.11:8890/", status_key: "keytwo", paused: true });
    expect(renamed).toMatchObject({ name: "vpn-4", url: "http://192.0.2.11:8888", exit_hint: "UK", paused: true, has_login: true, has_status_key: true });
    expect(renamed.id).toBe(made.id);
    expect(getRoute(made.id).name).toBe("vpn-4");
    const cleared = updateRoute(made.id, { login: null });
    expect(cleared.has_login).toBe(false);
    expect(internalLogin(made.id)).toBeNull();
    expect(refusal(() => updateRoute(made.id, { name: "other-1" })).message).toContain("already exists");
    expect(refusal(() => updateRoute(made.id, { url: "socks5://192.0.2.10:1080" })).code).toBe("unsupported_proxy");
    expect(refusal(() => updateRoute("route_zzzzzzzz", {})).code).toBe("unknown_route");
  });

  test("pause and resume", () => {
    const made = createRoute({ name: "vpn-5", url: "http://192.0.2.10:8888" });
    expect(pauseRoute("vpn-5").paused).toBe(true);
    expect(getRoute(made.id).paused).toBe(true);
    expect(resumeRoute(made.id).paused).toBe(false);
  });

  test("deleteRoute refuses while rules use it, then works", () => {
    const made = createRoute({ name: "vpn-6", url: "http://192.0.2.10:8888" });
    putRule({ match: { kind: "purpose", purpose: "search" }, route: made.id, strict: false });
    putRule({ match: { kind: "purpose", purpose: "page.fetch" }, route: "vpn-6", strict: false });
    const busy = refusal(() => deleteRoute("vpn-6"));
    expect(busy.code).toBe("route_in_use");
    expect(busy.message).toContain("is used by 2 rules");
    // Moving both rules off the route lets it go.
    putRule({ match: { kind: "purpose", purpose: "search" }, route: "direct", strict: false });
    putRule({ match: { kind: "purpose", purpose: "page.fetch" }, route: "direct", strict: false });
    expect(deleteRoute("vpn-6")).toBeUndefined();
    expect(refusal(() => getRoute(made.id)).code).toBe("unknown_route");
    expect(listRoutes()).toHaveLength(0);
  });

  test("a rule naming the route by name blocks deletion", () => {
    const made = createRoute({ name: "vpn-7", url: "http://192.0.2.10:8888" });
    ensureDefaultRule();
    db.update(egressRules).set({ route: "vpn-7" }).run();
    const busy = refusal(() => deleteRoute(made.id));
    expect(busy.message).toContain("is used by 1 rules");
  });
});

describe("rules", () => {
  test("ensureDefaultRule is idempotent and the default rule cannot be deleted", () => {
    ensureDefaultRule();
    ensureDefaultRule();
    const rules = listRules();
    expect(rules).toHaveLength(1);
    expect(rules[0]).toEqual({ match: { kind: "default" }, route: "direct", strict: false });
    const refused = refusal(() => deleteRule("default"));
    expect(refused.code).toBe("invalid_route");
    expect(refused.message).toBe("The default rule cannot be deleted. Change its route instead.");
    expect(listRules()).toHaveLength(1);
  });

  test("putRule stores purpose, host and default rules; one rule per match", () => {
    const made = createRoute({ name: "vpn-8", url: "http://192.0.2.10:8888" });
    putRule({ match: { kind: "purpose", purpose: "search" }, route: made.id, strict: true });
    putRule({ match: { kind: "host", pattern: "*.Example.COM." }, route: "vpn-8", strict: false });
    putRule({ match: { kind: "default" }, route: "direct", strict: false });
    const rules = listRules();
    expect(rules).toHaveLength(3);
    expect(rules.find((rule) => rule.match.kind === "purpose")).toEqual({ match: { kind: "purpose", purpose: "search" }, route: made.id, strict: true });
    expect(rules.find((rule) => rule.match.kind === "host")).toEqual({ match: { kind: "host", pattern: "*.example.com" }, route: made.id, strict: false });
    expect(rules.find((rule) => rule.match.kind === "default")).toEqual({ match: { kind: "default" }, route: "direct", strict: false });
    // A second write for the same match replaces it.
    putRule({ match: { kind: "purpose", purpose: "search" }, route: "direct", strict: false });
    expect(listRules()).toHaveLength(3);
    expect(listRules().find((rule) => rule.match.kind === "purpose")).toEqual({ match: { kind: "purpose", purpose: "search" }, route: "direct", strict: false });
    expect(deleteRule("purpose:search")).toBeUndefined();
    expect(listRules().some((rule) => rule.match.kind === "purpose")).toBe(false);
    expect(deleteRule("host:*.example.com")).toBeUndefined();
    expect(listRules()).toHaveLength(1);
  });

  test("an unknown purpose, a bad host pattern and an unknown route are refused", () => {
    const badPurpose = refusal(() => putRule({ match: { kind: "purpose", purpose: "news.page" }, route: "direct", strict: false }));
    expect(badPurpose.code).toBe("invalid_route");
    expect(badPurpose.message).toContain("news.page");
    for (const pattern of ["*.", "*.*.example.com", "exa mple.com", "", "*.example"]) {
      const bad = refusal(() => putRule({ match: { kind: "host", pattern }, route: "direct", strict: false }));
      expect(bad.code).toBe("invalid_route");
      expect(bad.message.toLowerCase()).toContain("host");
    }
    const badRoute = refusal(() => putRule({ match: { kind: "purpose", purpose: "search" }, route: "route_zzzzzzzz", strict: false }));
    expect(badRoute.code).toBe("unknown_route");
    expect(listRules()).toHaveLength(0);
  });

  test("deleting a rule that does not exist changes nothing", () => {
    ensureDefaultRule();
    expect(deleteRule("purpose:update.check")).toBeUndefined();
    expect(listRules()).toHaveLength(1);
  });
});

describe("routes and rules together", () => {
  test("a rename keeps a rule working because rules point at the id", () => {
    const made = createRoute({ name: "vpn-1", url: "http://192.0.2.10:8888" });
    putRule({ match: { kind: "purpose", purpose: "search" }, route: "vpn-1", strict: false });
    updateRoute("vpn-1", { name: "renamed" });
    const { routes, rules } = loadForResolve();
    expect(resolveEgress({ purpose: "search", routes, rules }).route).toMatchObject({ id: made.id, name: "renamed" });
  });

  test("loadForResolve makes the default rule and resolveEgress picks direct, a route and a host rule", () => {
    const made = createRoute({ name: "vpn-2", url: "http://192.0.2.10:8888", exit_hint: "US" });
    putRule({ match: { kind: "purpose", purpose: "file.download" }, route: made.id, strict: false });
    putRule({ match: { kind: "host", pattern: "*.example.com" }, route: "direct", strict: false });
    const loaded = loadForResolve();
    expect(loaded.rules.some((rule) => rule.match.kind === "default")).toBe(true);

    // 1. Nothing else matches, so the default rule sends it direct.
    expect(resolveEgress({ purpose: "search", host: "example.org", ...loaded }).route).toBe("direct");
    // 2. The purpose rule sends web searches through the route.
    expect(resolveEgress({ purpose: "file.download", host: "example.org", ...loaded }).route).toMatchObject({ id: made.id });
    // 3. A host rule wins over the purpose rule for its hosts.
    expect(resolveEgress({ purpose: "file.download", host: "a.example.com", ...loaded }).route).toBe("direct");
  });

  test("a paused route refuses through resolveEgress", () => {
    const made = createRoute({ name: "vpn-3", url: "http://192.0.2.10:8888" });
    putRule({ match: { kind: "purpose", purpose: "search" }, route: made.id, strict: false });
    pauseRoute(made.id);
    const loaded = loadForResolve();
    const problem = (() => { try { resolveEgress({ purpose: "search", ...loaded }); return null; } catch (error) { return error; } })();
    expect(problem).toBeInstanceOf(EgressError);
    expect((problem as EgressError).code).toBe("route_paused");
  });
});
