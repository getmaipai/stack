// Route-mode guard: the refusals before anything is sent through a route.
// Plan: docs/plans/egress-routes-2026-11-28.md ("Security and privacy", guard modes).
import { egressError, type EgressError } from "./types";

const INVALID_FETCH_TARGET_MESSAGE =
  "Only http and https addresses can be fetched, and the address must not contain a user name.";

/** An IPv4 dotted quad, or nothing. */
function ipv4Parts(host: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (match === null) return null;
  const parts = match.slice(1).map(Number);
  return parts.every((part) => part <= 255) ? parts : null;
}

/** True when an IPv4 address falls inside a refused range given as base and prefix length. */
function inV4Range(parts: number[], base: string, bits: number): boolean {
  const value = ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
  const b = base.split(".").map(Number);
  const baseValue = ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) === (baseValue & mask);
}

// Refused IPv4 ranges: private, loopback, link-local, reserved and multicast (plan list).
const REFUSED_V4: Array<{ base: string; bits: number }> = [
  { base: "0.0.0.0", bits: 8 },
  { base: "10.0.0.0", bits: 8 },
  { base: "100.64.0.0", bits: 10 },
  { base: "127.0.0.0", bits: 8 },
  { base: "169.254.0.0", bits: 16 },
  { base: "172.16.0.0", bits: 12 },
  { base: "192.0.0.0", bits: 24 },
  { base: "192.168.0.0", bits: 16 },
  { base: "198.18.0.0", bits: 15 },
  { base: "224.0.0.0", bits: 4 },
  { base: "240.0.0.0", bits: 4 },
];

function v4IsRefused(parts: number[]): boolean {
  return REFUSED_V4.some((range) => inV4Range(parts, range.base, range.bits));
}

/** Expand an IPv6 address with at most one "::" into eight hextets. */
function expandIpv6(body: string): string[] | null {
  // Accept an embedded IPv4 tail like "::ffff:192.0.2.1".
  const dotted = /^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(body);
  if (dotted !== null) {
    const octets = dotted[2]!.split(".").map(Number);
    if (!octets.every((octet) => octet <= 255)) return null;
    const high = ((octets[0]! << 8) | octets[1]!).toString(16);
    const low = ((octets[2]! << 8) | octets[3]!).toString(16);
    body = `${dotted[1]}${high}:${low}`;
  }
  const halves = body.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): string[] | null => {
    if (part === "") return [];
    const groups = part.split(":");
    return groups.every((group) => /^[0-9a-f]{1,4}$/.test(group)) ? groups : null;
  };
  const head = parse(halves[0]!);
  if (head === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = parse(halves[1]!);
  if (tail === null) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  return [...head, ...Array<string>(missing).fill("0"), ...tail];
}

/** True when an IPv6 literal is loopback, unspecified, unique-local, link-local, multicast, or an IPv4-mapped refused address. */
function v6IsRefused(inner: string): boolean {
  const hextets = expandIpv6(inner);
  if (hextets === null) return false;
  const words = hextets.map((group) => parseInt(group, 16));
  const hex = words.map((word) => word.toString(16));
  if (hex.every((word) => word === "0")) return true; // :: and ::0.0.0.0
  if (hex.join(":") === "0:0:0:0:0:0:0:1") return true; // ::1
  if ((words[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((words[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((words[0]! & 0xff00) === 0xff00) return true; // ff00::/8
  if (hex.slice(0, 5).every((word) => word === "0") && hex[5] === "ffff") {
    const parts = [
      parseInt(hex[6]!, 16) >> 8,
      parseInt(hex[6]!, 16) & 0xff,
      parseInt(hex[7]!, 16) >> 8,
      parseInt(hex[7]!, 16) & 0xff,
    ];
    return v4IsRefused(parts);
  }
  return false;
}

// Names that always mean "inside the home network".
const INTERNAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa"];

/** True when an address (IPv4 dotted quad or IPv6, no brackets) is private, loopback, link-local, metadata, reserved or unparseable. Used on resolved answers, so a listed name cannot point inside the home network. */
export function addressIsRefused(address: string): boolean {
  const text = address.trim().toLowerCase();
  const v4 = ipv4Parts(text);
  if (v4 !== null) return v4IsRefused(v4);
  if (!text.includes(":")) return true;
  return expandIpv6(text) === null ? true : v6IsRefused(text);
}

/** The route-mode refusal for one target url, or null when it may be fetched. */
export function checkRouteTarget(url: string): EgressError | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return egressError("invalid_route", { message: INVALID_FETCH_TARGET_MESSAGE });
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.hostname === "" || parsed.username !== "" || parsed.password !== "") {
    return egressError("invalid_route", { message: INVALID_FETCH_TARGET_MESSAGE });
  }
  const host = parsed.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    return v6IsRefused(host.slice(1, -1))
      ? egressError("private_target")
      : null;
  }
  const v4 = ipv4Parts(host);
  if (v4 !== null) {
    return v4IsRefused(v4) ? egressError("private_target") : null;
  }
  // One trailing dot (the root label) still means the same name: strip it before the name checks.
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  if (name === "localhost") return egressError("private_target");
  if (INTERNAL_SUFFIXES.some((suffix) => name.endsWith(suffix))) return egressError("private_target");
  if (!name.includes(".")) return egressError("private_target");
  return null;
}

/** At most five redirects are followed, and every hop passes the guard. */
export const MAX_REDIRECTS = 5;

/** Resolve a redirect Location against the current url, guarding the result. */
export function nextHop(
  current: string,
  location: string,
  hopsSoFar: number,
): { url: string } | EgressError {
  let target: URL;
  try {
    target = new URL(location, current);
  } catch {
    return egressError("redirect_refused");
  }
  if (hopsSoFar >= MAX_REDIRECTS) return egressError("redirect_refused");
  const problem = checkRouteTarget(target.href);
  if (problem !== null) return egressError("redirect_refused");
  return { url: target.href };
}
