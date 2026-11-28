import { describe, expect, test } from "bun:test";
import { checkRouteTarget, nextHop } from "@/egress/guard";
import type { EgressError } from "@/egress/types";

const refused = (url: string): EgressError => {
  const problem = checkRouteTarget(url);
  if (problem === null) throw new Error(`expected a refusal for ${url}`);
  return problem;
};

const INVALID_MESSAGE =
  "Only http and https addresses can be fetched, and the address must not contain a user name.";

describe("checkRouteTarget, public targets pass", () => {
  test("public names and addresses are fetchable", () => {
    for (const url of [
      "http://example.com/", "https://example.com/path?q=1", "https://a.b.example.com:8443/x",
      "http://192.0.2.1/", "https://198.51.100.7/x", "http://203.0.113.9",
    ]) {
      expect(checkRouteTarget(url)).toBe(null);
    }
  });
});

describe("checkRouteTarget, scheme and login", () => {
  test("a scheme other than http or https is an invalid_route", () => {
    for (const url of ["ftp://example.com/", "file:///etc/passwd", "gopher://example.com/"]) {
      const error = refused(url);
      expect(error.code).toBe("invalid_route");
      expect(error.message).toBe(INVALID_MESSAGE);
    }
  });

  test("a user name in the address is an invalid_route", () => {
    for (const url of ["http://user@example.com/", "https://user:pw@example.com/"]) {
      const error = refused(url);
      expect(error.code).toBe("invalid_route");
      expect(error.message).toBe(INVALID_MESSAGE);
    }
  });

  test("an unparsable address is an invalid_route", () => {
    expect(refused("not a url at all").code).toBe("invalid_route");
  });
});

describe("checkRouteTarget, IPv4 ranges", () => {
  test("each refused range with an edge on both sides", () => {
    const refusedAddresses = [
      "0.0.0.0", "0.255.255.255",           // 0/8
      "10.0.0.1", "10.255.255.255",         // 10/8
      "100.64.0.0", "100.127.255.255",      // 100.64/10
      "127.0.0.1", "127.255.255.255",       // 127/8
      "169.254.0.1", "169.254.255.255",     // 169.254/16
      "172.16.0.0", "172.31.255.255",       // 172.16/12
      "192.0.0.1", "192.0.0.255",           // 192.0.0/24
      "192.168.9.9", "192.168.255.255",     // 192.168/16
      "198.18.0.0", "198.19.255.255",       // 198.18/15
      "224.0.0.1", "239.255.255.255",       // 224/4
      "240.0.0.1", "255.255.255.255",       // 240/4
    ];
    for (const address of refusedAddresses) {
      expect(refused(`http://${address}/`).code).toBe("private_target");
    }
  });

  test("addresses just outside each range pass", () => {
    const passed = [
      "1.0.0.0", "9.255.255.255", "11.0.0.0",
      "100.63.255.255", "100.128.0.0",
      "126.255.255.255", "128.0.0.0",
      "169.253.255.255", "169.255.0.1",
      "172.15.255.255", "172.32.0.0",
      "192.0.1.0", "191.255.255.255",
      "192.169.0.1", "193.0.0.1",
      "198.17.255.255", "198.20.0.0",
      "223.255.255.255",
    ];
    for (const address of passed) {
      expect(checkRouteTarget(`http://${address}/`)).toBe(null);
    }
  });

  test("decimal, octal and hex spellings are refused like the dotted form", () => {
    for (const url of ["http://2130706433/", "http://0x7f.1/", "http://0177.0.0.1/"]) {
      expect(refused(url).code).toBe("private_target");
    }
    // A public address in decimal spelling still passes.
    expect(checkRouteTarget("http://3221225985/")).toBe(null); // 192.0.2.1
  });
});

describe("checkRouteTarget, IPv6 literals", () => {
  test("loopback, unspecified, unique-local, link-local and multicast are refused", () => {
    for (const url of [
      "http://[::]/", "http://[::1]/", "http://[fd00::1]/", "http://[fc00::]/",
      "http://[fe80::1]/", "http://[ff02::2]/",
    ]) {
      expect(refused(url).code).toBe("private_target");
    }
  });

  test("IPv4-mapped forms are refused when the IPv4 part is refused", () => {
    expect(refused("http://[::ffff:127.0.0.1]/").code).toBe("private_target");
    expect(refused("http://[::ffff:10.0.0.1]/").code).toBe("private_target");
    expect(checkRouteTarget("http://[::ffff:192.0.2.1]/")).toBe(null);
  });

  test("a public IPv6 literal passes", () => {
    expect(checkRouteTarget("https://[2001:db8::1]/")).toBe(null);
  });
});

describe("checkRouteTarget, internal names", () => {
  test("localhost and the internal endings are refused", () => {
    for (const url of [
      "http://localhost/", "http://api.localhost/", "http://printer.local/",
      "http://nas.internal/", "http://hub.lan/", "http://desk.home.arpa/",
    ]) {
      expect(refused(url).code).toBe("private_target");
    }
  });

  test("a name with no dot that is not an IP literal is refused", () => {
    expect(refused("http://server/").code).toBe("private_target");
    expect(refused("http://nas:8080/").code).toBe("private_target");
  });

  test("a public dotted name passes", () => {
    expect(checkRouteTarget("http://www.example.com/")).toBe(null);
  });
});

describe("nextHop", () => {
  const current = "https://example.com/a/b";

  test("a relative Location is resolved against the current url", () => {
    const hop = nextHop(current, "../c", 0);
    if ("code" in hop) throw new Error(`unexpected refusal: ${hop.message}`);
    expect(hop.url).toBe("https://example.com/c");
  });

  test("an absolute Location to a public host passes", () => {
    const hop = nextHop(current, "https://203.0.113.9/new", 2);
    if ("code" in hop) throw new Error(`unexpected refusal: ${hop.message}`);
    expect(hop.url).toBe("https://203.0.113.9/new");
  });

  test("a redirect to a private address is refused with redirect_refused", () => {
    const hop = nextHop(current, "http://192.168.1.10/", 1);
    expect("code" in hop ? hop.code : null).toBe("redirect_refused");
    if ("code" in hop) {
      expect(hop.status).toBe(502);
      expect(hop.message).toBe(
        "The site redirected to an address the Stack does not fetch. Nothing more was sent.",
      );
    }
  });

  test("the limit is five redirects", () => {
    const fourth = nextHop(current, "https://example.com/again", 4);
    expect("url" in fourth).toBe(true);
    const sixth = nextHop(current, "https://example.com/too-far", 5);
    expect("code" in sixth ? sixth.code : null).toBe("redirect_refused");
  });

  test("a redirect to an unusable target is refused", () => {
    const hop = nextHop(current, "ftp://example.com/x", 0);
    expect("code" in hop ? hop.code : null).toBe("redirect_refused");
  });
});
