import { describe, expect, test } from "bun:test";
import { resolveEgress } from "@/egress/resolve";
import { EgressError, type EgressRoute, type EgressRule } from "@/egress/types";

const vpn1 = (): EgressRoute => ({
  id: "route_aaa111", name: "vpn-1", kind: "http", url: "http://192.0.2.10:8888",
  has_login: false, exit_hint: "US", paused: false,
});
const vpn3 = (): EgressRoute => ({
  id: "route_bbb222", name: "vpn-3", kind: "http", url: "http://192.0.2.11:8888",
  has_login: true, exit_hint: "UK", paused: false,
});
const vpn9paused = (): EgressRoute => ({
  id: "route_ccc333", name: "vpn-9", kind: "http", url: "http://192.0.2.12:8888",
  has_login: false, exit_hint: "", paused: true,
});

const routes = (): EgressRoute[] => [vpn1(), vpn3(), vpn9paused()];

const purposeRule = (purpose: string, route: string, strict = false): EgressRule => ({
  match: { kind: "purpose", purpose }, route, strict,
});
const hostRule = (pattern: string, route: string): EgressRule => ({
  match: { kind: "host", pattern }, route, strict: false,
});
const defaultRule = (route: string): EgressRule => ({
  match: { kind: "default" }, route, strict: false,
});

const refusal = (run: () => unknown): EgressError => {
  try {
    run();
  } catch (error) {
    return error as EgressError;
  }
  throw new Error("expected an EgressError, nothing was thrown");
};

describe("resolveEgress, plain order", () => {
  test("no rules at all means direct through the default", () => {
    const result = resolveEgress({ purpose: "search", routes: routes(), rules: [] });
    expect(result).toEqual({ route: "direct", rule: "default" });
  });

  test("a default rule naming a route is used", () => {
    const result = resolveEgress({ purpose: "search", routes: routes(), rules: [defaultRule("route_aaa111")] });
    expect(result.route).toEqual(vpn1());
    expect(result.rule).toBe("default");
  });

  test("the purpose rule beats the default rule", () => {
    const result = resolveEgress({
      purpose: "search", routes: routes(),
      rules: [defaultRule("route_aaa111"), purposeRule("search", "route_bbb222")],
    });
    expect(result.route).toEqual(vpn3());
    expect(result.rule).toBe("purpose");
    expect(result.matched).toBe("search");
  });

  test("the job default purpose rule is used when this purpose has none", () => {
    const result = resolveEgress({
      purpose: "media.segments", jobDefaultPurpose: "podcast.episode", routes: routes(),
      rules: [purposeRule("podcast.episode", "route_bbb222")],
    });
    expect(result.route).toEqual(vpn3());
    expect(result.rule).toBe("purpose");
    expect(result.matched).toBe("podcast.episode");
  });

  test("this purpose wins over the job default purpose", () => {
    const result = resolveEgress({
      purpose: "media.segments", jobDefaultPurpose: "podcast.episode", routes: routes(),
      rules: [purposeRule("media.segments", "route_aaa111"), purposeRule("podcast.episode", "route_bbb222")],
    });
    expect(result.route).toEqual(vpn1());
  });

  test("the host rule beats the purpose rule", () => {
    const result = resolveEgress({
      purpose: "search", host: "a.example.com", routes: routes(),
      rules: [purposeRule("search", "route_bbb222"), hostRule("*.example.com", "route_aaa111")],
    });
    expect(result.route).toEqual(vpn1());
    expect(result.rule).toBe("host");
    expect(result.matched).toBe("*.example.com");
  });

  test("an unmatched host falls through to the purpose rule", () => {
    const result = resolveEgress({
      purpose: "search", host: "a.other.test", routes: routes(),
      rules: [purposeRule("search", "route_bbb222"), hostRule("*.example.com", "route_aaa111")],
    });
    expect(result.route).toEqual(vpn3());
    expect(result.rule).toBe("purpose");
  });

  test("the exact host wins over a suffix, whatever the order", () => {
    const result = resolveEgress({
      purpose: "search", host: "a.example.com", routes: routes(),
      rules: [hostRule("*.example.com", "route_aaa111"), hostRule("a.example.com", "route_bbb222")],
    });
    expect(result.route).toEqual(vpn3());
    expect(result.matched).toBe("a.example.com");
  });

  test("the longest suffix wins among suffixes", () => {
    const result = resolveEgress({
      purpose: "search", host: "x.a.example.com", routes: routes(),
      rules: [hostRule("*.example.com", "route_aaa111"), hostRule("*.a.example.com", "route_bbb222")],
    });
    expect(result.route).toEqual(vpn3());
    expect(result.matched).toBe("*.a.example.com");
  });

  test("a suffix does not match the bare domain", () => {
    const result = resolveEgress({
      purpose: "search", host: "example.com", routes: routes(),
      rules: [defaultRule("direct"), hostRule("*.example.com", "route_aaa111")],
    });
    expect(result.route).toBe("direct");
    expect(result.rule).toBe("default");
  });
});

describe("resolveEgress, the call's own egress", () => {
  test("the call beats the host rule and the purpose rule", () => {
    const result = resolveEgress({
      call: "vpn-3", purpose: "search", host: "a.example.com", routes: routes(),
      rules: [hostRule("*.example.com", "route_aaa111"), purposeRule("search", "route_aaa111")],
    });
    expect(result.route).toEqual(vpn3());
    expect(result.rule).toBe("call");
  });

  test("the call may name a route by its id", () => {
    const result = resolveEgress({ call: "route_bbb222", purpose: "search", routes: routes(), rules: [] });
    expect(result.route).toEqual(vpn3());
    expect(result.rule).toBe("call");
  });

  test("direct as the call resolves without any route lookup", () => {
    const result = resolveEgress({
      call: "direct", purpose: "search", routes: [],
      rules: [purposeRule("search", "route_missing")],
    });
    expect(result).toEqual({ route: "direct", rule: "call" });
  });

  test("a call naming no route refuses with unknown_route, never direct", () => {
    const error = refusal(() => resolveEgress({ call: "vpn-9x", purpose: "search", routes: routes(), rules: [] }));
    expect(error.code).toBe("unknown_route");
    expect(error.message).toContain("vpn-9x");
  });

  test("a paused route named by the call refuses with route_paused", () => {
    const error = refusal(() => resolveEgress({ call: "vpn-9", purpose: "search", routes: routes(), rules: [] }));
    expect(error.code).toBe("route_paused");
    expect(error.message).toContain("vpn-9");
  });

  test("a paused route named by a rule also refuses", () => {
    const error = refusal(() => resolveEgress({
      purpose: "search", routes: routes(), rules: [purposeRule("search", "route_ccc333")],
    }));
    expect(error.code).toBe("route_paused");
  });
});

describe("resolveEgress, the strict lock", () => {
  test("a strict purpose rule refuses another route", () => {
    const error = refusal(() => resolveEgress({
      call: "vpn-1", purpose: "search", routes: routes(),
      rules: [purposeRule("search", "route_bbb222", true)],
    }));
    expect(error.code).toBe("egress_locked");
    expect(error.status).toBe(422);
    expect(error.message).toBe(
      "Web searches must use vpn-3 because that rule is strict. Send no route, or change the rule.",
    );
  });

  test("a strict rule accepts the same route named by id", () => {
    const result = resolveEgress({
      call: "route_bbb222", purpose: "search", routes: routes(),
      rules: [purposeRule("search", "vpn-3", true)],
    });
    expect(result.route).toEqual(vpn3());
  });

  test("a strict rule refusing direct sends nothing", () => {
    const error = refusal(() => resolveEgress({
      call: "direct", purpose: "search", routes: routes(),
      rules: [purposeRule("search", "route_bbb222", true)],
    }));
    expect(error.code).toBe("egress_locked");
  });

  test("a non-strict rule lets the call through", () => {
    const result = resolveEgress({
      call: "vpn-1", purpose: "search", routes: routes(),
      rules: [purposeRule("search", "route_bbb222", false)],
    });
    expect(result.route).toEqual(vpn1());
  });

  test("a strict rule for another purpose does not lock this call", () => {
    const result = resolveEgress({
      call: "vpn-1", purpose: "search", routes: routes(),
      rules: [purposeRule("podcast.episode", "route_bbb222", true)],
    });
    expect(result.route).toEqual(vpn1());
  });
});

describe("resolveEgress, refusals", () => {
  test("an unknown purpose throws unknown_purpose", () => {
    const error = refusal(() => resolveEgress({ purpose: "news.page", routes: routes(), rules: [] }));
    expect(error.code).toBe("unknown_purpose");
    expect(error.message).toContain("news.page");
  });

  test("a rule naming a missing route id throws unknown_route, never falls back to direct", () => {
    const error = refusal(() => resolveEgress({
      purpose: "search", routes: routes(), rules: [purposeRule("search", "route_ddd444")],
    }));
    expect(error.code).toBe("unknown_route");
    expect(error.message).toContain("route_ddd444");
  });

  test("a default rule naming a missing route also fails closed", () => {
    const error = refusal(() => resolveEgress({
      purpose: "search", routes: routes(), rules: [defaultRule("route_ddd444")],
    }));
    expect(error.code).toBe("unknown_route");
  });

  test("a host rule naming a missing route also fails closed", () => {
    const error = refusal(() => resolveEgress({
      purpose: "search", host: "a.example.com", routes: routes(),
      rules: [hostRule("*.example.com", "route_ddd444")],
    }));
    expect(error.code).toBe("unknown_route");
  });
});
