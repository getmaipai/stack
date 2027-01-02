import { describe, expect, test } from "bun:test";
import {
  DIRECT,
  EGRESS_PURPOSES,
  EgressError,
  EgressRouteSchema,
  EgressRuleSchema,
  type EgressRoute,
  egressError,
  hostMatches,
  isPurpose,
  normalizeHost,
  routeUrlProblem,
  validHostPattern,
  validRouteName,
} from "@/egress/types";

const EXPECTED_IDS = [
  "search", "page.fetch", "media.segments", "podcast.episode", "media.fetch",
  "youtube",
  "youtube.save",
  "youtube.check", "file.download", "model.download", "engine.download", "engine.environment",
  "update.check", "lora.install", "lora.browse", "route.test", "browser.session", "notify",
];

describe("purpose registry", () => {
  test("every purpose id is present, unique and routable, in the plan's order", () => {
    const ids: string[] = EGRESS_PURPOSES.map((purpose) => purpose.id);
    expect(ids).toEqual(EXPECTED_IDS);
    expect(new Set(ids).size).toBe(ids.length);
    for (const purpose of EGRESS_PURPOSES) {
      expect(purpose.routable).toBe(true);
      expect(purpose.label.length).toBeGreaterThan(0);
    }
  });

  test("isPurpose accepts declared ids and refuses anything else", () => {
    expect(isPurpose("search")).toBe(true);
    expect(isPurpose("browser.session")).toBe(true);
    expect(isPurpose("news.page")).toBe(false);
    expect(isPurpose("")).toBe(false);
  });

  test("DIRECT is the reserved word", () => {
    expect(DIRECT).toBe("direct");
  });
});

describe("validRouteName", () => {
  test("accepts ordinary names", () => {
    expect(validRouteName("vpn-1")).toBe(true);
    expect(validRouteName("v")).toBe(true);
    expect(validRouteName("exit9")).toBe(true);
    expect(validRouteName("a".repeat(31))).toBe(true);
  });

  test("refuses direct, uppercase, 32 characters and a leading dash", () => {
    expect(validRouteName(DIRECT)).toBe(false);
    expect(validRouteName("VPN-1")).toBe(false);
    expect(validRouteName("a".repeat(32))).toBe(false);
    expect(validRouteName("-vpn")).toBe(false);
    expect(validRouteName("")).toBe(false);
    expect(validRouteName("vpn 1")).toBe(false);
    expect(validRouteName("vpn_1")).toBe(false);
  });
});

describe("normalizeHost", () => {
  test("lowercases and strips one trailing dot", () => {
    expect(normalizeHost("Example.COM")).toBe("example.com");
    expect(normalizeHost("example.com.")).toBe("example.com");
    expect(normalizeHost("api.Example.com.")).toBe("api.example.com");
  });

  test("converts a unicode name to punycode", () => {
    expect(normalizeHost("BÜCHER.EXAMPLE")).toBe("xn--bcher-kva.example");
    expect(normalizeHost("中文.example")).toBe("xn--fiq228c.example");
  });

  test("leaves an ascii punycode name alone", () => {
    expect(normalizeHost("api.xn--fiqs8s.example")).toBe("api.xn--fiqs8s.example");
  });

  test("throws RangeError on an empty or unparsable host", () => {
    expect(() => normalizeHost("")).toThrow(RangeError);
    expect(() => normalizeHost(".")).toThrow(RangeError);
    expect(() => normalizeHost("exa mple.com")).toThrow(RangeError);
    expect(() => normalizeHost("example/com")).toThrow(RangeError);
  });
});

describe("validHostPattern", () => {
  test("accepts an exact host or a star suffix with a dot", () => {
    expect(validHostPattern("example.com")).toBe(true);
    expect(validHostPattern("api.example.com")).toBe(true);
    expect(validHostPattern("*.example.com")).toBe(true);
    expect(validHostPattern("*.a.example.com")).toBe(true);
  });

  test("refuses a bare suffix, a misplaced star, further stars and empty hosts", () => {
    expect(validHostPattern("*.com")).toBe(false);
    expect(validHostPattern("*example.com")).toBe(false);
    expect(validHostPattern("*.*.example.com")).toBe(false);
    expect(validHostPattern("**")).toBe(false);
    expect(validHostPattern("")).toBe(false);
    expect(validHostPattern("exa mple.com")).toBe(false);
  });
});

describe("hostMatches", () => {
  test("exact equality after normalisation", () => {
    expect(hostMatches("example.com", "Example.COM.")).toBe("exact");
    expect(hostMatches("api.example.com", "api.example.com")).toBe("exact");
    expect(hostMatches("example.com", "other.example.com")).toBe(null);
  });

  test("suffix matches below the suffix but never the suffix itself", () => {
    expect(hostMatches("*.example.com", "a.example.com")).toBe("suffix");
    expect(hostMatches("*.example.com", "a.b.example.com")).toBe("suffix");
    expect(hostMatches("*.example.com", "example.com")).toBe(null);
    expect(hostMatches("*.example.com", "notexample.com")).toBe(null);
    expect(hostMatches("*.example.com", "a.other.example.com")).toBe("suffix");
  });

  test("compares unicode and punycode spellings as equal", () => {
    expect(hostMatches("*.例子.example", "api.例子.example")).toBe("suffix");
    expect(hostMatches("*.例子.example", "api.xn--fsqu00a.example")).toBe("suffix");
    expect(hostMatches("*.xn--fsqu00a.example", "api.例子.example")).toBe("suffix");
  });

  test("an unusable host or pattern simply does not match", () => {
    expect(hostMatches("example.com", "")).toBe(null);
    expect(hostMatches("", "example.com")).toBe(null);
  });
});

describe("routeUrlProblem", () => {
  test("http and https addresses with a host and no login are fine", () => {
    expect(routeUrlProblem("http://192.0.2.10:8888")).toBe(null);
    expect(routeUrlProblem("https://proxy.example.com/")).toBe(null);
  });

  test("socks proxies give unsupported_proxy with the plan's message", () => {
    const message = "Only HTTP proxies work today. Use the proxy's HTTP port (8888 on gluetun).";
    for (const url of ["socks5://192.0.2.10:1080", "socks5h://192.0.2.10:1080", "socks4://192.0.2.10:1080"]) {
      expect(routeUrlProblem(url)).toEqual({ code: "unsupported_proxy", message });
    }
  });

  test("a login in the address gives invalid_route with the login message", () => {
    const message = "Put the proxy's user name and password in the login fields, not in the address.";
    expect(routeUrlProblem("http://user:pw@192.0.2.10:8888")).toEqual({ code: "invalid_route", message });
    expect(routeUrlProblem("http://user@192.0.2.10:8888")).toEqual({ code: "invalid_route", message });
  });

  test("anything unparsable or another scheme gives invalid_route with the form message", () => {
    const message = "That is not a web address. Use the form http://192.0.2.10:8888.";
    for (const url of ["not a url", "", "ftp://example.com", "http://", "/just/a/path"]) {
      expect(routeUrlProblem(url)).toEqual({ code: "invalid_route", message });
    }
  });
});

describe("record schemas", () => {
  test("EgressRouteSchema accepts a good record and refuses other kinds", () => {
    const route: EgressRoute = {
      id: "route_aaa111", name: "vpn-1", kind: "http", url: "http://192.0.2.10:8888",
      has_login: false, exit_hint: "US", paused: false,
    };
    expect(EgressRouteSchema.parse(route)).toEqual(route);
    expect(EgressRouteSchema.safeParse({ ...route, kind: "socks5" }).success).toBe(false);
  });

  test("EgressRuleSchema accepts each match kind and refuses an unknown one", () => {
    expect(EgressRuleSchema.safeParse({ match: { kind: "default" }, route: "direct", strict: false }).success).toBe(true);
    expect(EgressRuleSchema.safeParse({ match: { kind: "purpose", purpose: "search" }, route: "route_aaa111", strict: true }).success).toBe(true);
    expect(EgressRuleSchema.safeParse({ match: { kind: "host", pattern: "*.example.com" }, route: "route_aaa111", strict: false }).success).toBe(true);
    expect(EgressRuleSchema.safeParse({ match: { kind: "who" }, route: "direct", strict: false }).success).toBe(false);
  });
});

describe("egressError", () => {
  test("unknown_route names the route and carries status 422", () => {
    const error = egressError("unknown_route", { name: "vpn-9" });
    expect(error).toBeInstanceOf(EgressError);
    expect(error.code).toBe("unknown_route");
    expect(error.status).toBe(422);
    expect(error.message).toBe(
      "No route is named vpn-9, so nothing was sent. Pick a route from Network routes, or send `direct`.",
    );
  });

  test("every code carries the plan's status", () => {
    const statuses: Record<string, number> = {
      unknown_route: 422, route_paused: 409, route_down: 503, route_login_refused: 503,
      route_in_use: 409, egress_locked: 422, private_target: 422, unsupported_proxy: 422,
      unknown_purpose: 422, redirect_refused: 502, download_too_large: 507, no_space: 507,
      invalid_route: 422,
    };
    for (const [code, status] of Object.entries(statuses)) {
      expect(egressError(code as never).status).toBe(status);
    }
  });

  test("messages take their values from vars", () => {
    expect(egressError("route_paused", { name: "vpn-1" }).message).toBe(
      "The route vpn-1 is paused, so nothing was sent. Resume it in Network routes or pick another route.",
    );
    expect(egressError("route_down", { name: "vpn-1" }).message).toBe(
      "The route vpn-1 does not answer, so nothing was sent and no direct connection was tried. Check that its proxy is running, then press Test.",
    );
    expect(egressError("route_login_refused", { name: "vpn-1" }).message).toBe(
      "The proxy for vpn-1 refused the login. Enter its user name and password again in Network routes.",
    );
    expect(egressError("route_in_use", { name: "vpn-1", count: 3 }).message).toBe(
      "vpn-1 is used by 3 rules. Move those rules to another route or to direct, then delete it.",
    );
    expect(egressError("egress_locked", { purpose: "Web searches", name: "vpn-3" }).message).toBe(
      "Web searches must use vpn-3 because that rule is strict. Send no route, or change the rule.",
    );
    expect(egressError("private_target").message).toBe(
      "That address is inside the home network. The Stack does not send home-network addresses through a route.",
    );
    expect(egressError("unsupported_proxy").message).toBe(
      "Only HTTP proxies work today. Use the proxy's HTTP port (8888 on gluetun).",
    );
    expect(egressError("unknown_purpose", { purpose: "x" }).message).toBe(
      "No purpose is named x. Read the list at `/stack/v1/egress/purposes`.",
    );
    expect(egressError("redirect_refused").message).toBe(
      "The site redirected to an address the Stack does not fetch. Nothing more was sent.",
    );
    expect(egressError("download_too_large", { limit: "20 GB" }).message).toBe(
      "The file is larger than the 20 GB limit. Raise the limit in Settings or send `max_bytes`.",
    );
    expect(egressError("no_space").message).toBe(
      "This computer has too little free space for the file. Free some space and try again.",
    );
  });

  test("vars.message overrides the built text", () => {
    const error = egressError("invalid_route", { message: "Something else." });
    expect(error.code).toBe("invalid_route");
    expect(error.message).toBe("Something else.");
  });
});
