import net from "node:net";
import { mock } from "bun:test";
import * as dns from "node:dns/promises";
import { classifyHost, COVERED_HOSTS, GOOGLE_SIGN_IN } from "../src/egress/serviceWall/hosts";

export class LiveServiceRequestError extends Error {
  override readonly name = "LiveServiceRequestError";
  constructor(readonly host: string) { super(`A test tried to contact covered service host ${host}. Use a *.invalid fixture host and a loopback fake server.`); }
}
let originalFetchCalls = 0;
export function liveGuardOriginalFetchCalls(): number { return originalFetchCalls; }

export function guardedLookup<T extends (...args: any[]) => any>(underlying: T): T {
  return ((hostname: any, ...args: any[]) => {
    const host = typeof hostname === "string" ? hostname : String(hostname);
    if (covered(`https://${host}`)) throw new LiveServiceRequestError(host);
    return underlying(hostname, ...args);
  }) as T;
}

function covered(value: unknown): string | null {
  let url: URL;
  try { url = value instanceof URL ? value : value instanceof Request ? new URL(value.url) : new URL(String(value)); } catch { return null; }
  if (!["http:", "https:"].includes(url.protocol)) return null;
  const host = url.hostname.toLowerCase();
  if (host.endsWith(".invalid")) return null;
  if (classifyHost(host) || COVERED_HOSTS.some((base) => host === base || host.endsWith(`.${base}`)) || GOOGLE_SIGN_IN.some((base) => host === base || host.endsWith(`.${base}`)) || host.includes("invidious") || host.includes("piped")) return host;
  return null;
}

export function installLiveGuard(): void {
  // Copy first: the mock replaces the live namespace, so reading it inside the factory would recurse.
  const real = { ...dns };
  mock.module("node:dns/promises", () => ({ ...real, lookup: guardedLookup(real.lookup as any) }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: RequestInit) => {
    const host = covered(input); if (host) throw new LiveServiceRequestError(host);
    originalFetchCalls += 1;
    return originalFetch(input, init);
  }) as typeof fetch;
  const patchNet = (key: "connect" | "createConnection") => {
    const original = (net as any)[key];
    (net as any)[key] = function (...args: any[]) { const first = args[0]; const host = typeof first === "string" ? (typeof args[1] === "string" ? args[1] : null) : first?.host; if (host && !host.endsWith(".invalid") && (classifyHost(host) || COVERED_HOSTS.some((base) => host === base || host.endsWith(`.${base}`)) || GOOGLE_SIGN_IN.some((base) => host === base || host.endsWith(`.${base}`)) || /invidious|piped/i.test(host))) throw new LiveServiceRequestError(host); return original.apply(this, args); };
  };
  patchNet("connect"); patchNet("createConnection");
  const bunAny = Bun as any;
  const originalConnect = bunAny.connect;
  if (originalConnect) bunAny.connect = (options: any) => { const host = options?.hostname ?? options?.host; if (host && !host.endsWith(".invalid") && (classifyHost(host) || COVERED_HOSTS.some((base) => host === base || host.endsWith(`.${base}`)) || GOOGLE_SIGN_IN.some((base) => host === base || host.endsWith(`.${base}`)) || /invidious|piped/i.test(host))) throw new LiveServiceRequestError(host); return originalConnect(options); };
  for (const key of ["spawn", "spawnSync"] as const) {
    const original = bunAny[key];
    if (!original) continue;
    bunAny[key] = (argv: any, ...rest: any[]) => {
      const values = Array.isArray(argv) ? argv : [argv];
      for (const value of values) { const host = coveredArg(value); if (host) throw new LiveServiceRequestError(host); }
      return original(argv, ...rest);
    };
  }
}

function coveredArg(value: unknown): string | null { if (typeof value !== "string") return null; const match = /https?:\/\/[^/\s"'`]+/i.exec(value); return match ? covered(match[0]) : null; }
