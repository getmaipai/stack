// Which hosts the service wall covers (SERVICE-WALL-01). Routing facts, not limits: the numbers live in record.ts.
import { normalizeHost } from "../types";

export type ServiceGroup = "youtube" | "sponsorblock" | "dearrow" | "dislikes";
/** `image` and `stream` count under their own caps and are only sent for what a person opened. */
export type RequestKind = "api" | "image" | "stream";
export interface HostMatch { group: ServiceGroup; kind: RequestKind }

/** Google hosts that sign-in and token minting need. A person signing in to Google in the Stack browser is not a YouTube request. */
export const GOOGLE_SIGN_IN = ["accounts.google.com", "oauth2.googleapis.com", "jnn-pa.googleapis.com"];

const HOSTS: Array<[string, ServiceGroup, RequestKind]> = [
  ...["youtube.com", "youtu.be", "youtube-nocookie.com", "youtube.googleapis.com", "youtubei.googleapis.com", ...GOOGLE_SIGN_IN].map((h): [string, ServiceGroup, RequestKind] => [h, "youtube", "api"]),
  ["googlevideo.com", "youtube", "stream"],
  ["ytimg.com", "youtube", "image"],
  ["ggpht.com", "youtube", "image"],
  ["yt3.googleusercontent.com", "youtube", "image"],
  ["sponsor.ajay.app", "sponsorblock", "api"],
  ["dearrow.ajay.app", "dearrow", "api"],
  ["dearrow-thumb.ajay.app", "dearrow", "image"],
  ["returnyoutubedislikeapi.com", "dislikes", "api"],
];

const fixtureHosts = new Map<string, HostMatch>();
/** Tests only: name a made-up host as a covered one, so no test ever touches a real service. */
export function addFixtureHost(host: string, group: ServiceGroup = "youtube", kind: RequestKind = "api"): void { fixtureHosts.set(normalizeHost(host), { group, kind }); }
export function resetFixtureHosts(): void { fixtureHosts.clear(); }

const within = (host: string, base: string): boolean => host === base || host.endsWith(`.${base}`);

/** The wall's view of one request, or null when the host is not covered. Anything sent under the `youtube` purpose is covered. */
export function classifyHost(host: string, purpose?: string): HostMatch | null {
  let value: string;
  try { value = normalizeHost(host); } catch { return null; }
  if (purpose === "browser.session" && GOOGLE_SIGN_IN.some((base) => within(value, base))) return null;
  const fixture = fixtureHosts.get(value);
  if (fixture) return fixture;
  const row = HOSTS.find(([base]) => within(value, base));
  if (row) return { group: row[1], kind: row[2] };
  return ["youtube", "youtube.save", "youtube.check"].includes(purpose ?? "") ? { group: "youtube", kind: "api" } : null;
}

export const COVERED_HOSTS: string[] = HOSTS.map(([host]) => host).filter((host) => !GOOGLE_SIGN_IN.includes(host));
