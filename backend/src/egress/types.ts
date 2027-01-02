// Egress core types: purposes, names, hosts, urls and refusals.
// Plan: docs/plans/egress-routes-2026-11-28.md ("Model", "Refusals, in plain words").
import { z } from "zod";

/** A purpose the door can name. All routable in the first release. */
export const EGRESS_PURPOSES = [
  { id: "search", label: "Web searches", routable: true },
  { id: "page.fetch", label: "Page reads", routable: true },
  { id: "media.segments", label: "Video and audio from a link", routable: true },
  { id: "podcast.episode", label: "Podcast episodes", routable: true },
  { id: "media.fetch", label: "Video and audio downloads", routable: true },
  { id: "youtube", label: "YouTube", routable: true },
  { id: "youtube.save", label: "YouTube saves and downloads", routable: true },
  { id: "youtube.check", label: "YouTube channel checks", routable: true },
  { id: "file.download", label: "File downloads", routable: true },
  { id: "model.download", label: "Model and voice files", routable: true },
  { id: "engine.download", label: "Engine files", routable: true },
  { id: "engine.environment", label: "Engine environments", routable: true },
  { id: "update.check", label: "Update checks", routable: true },
  { id: "lora.install", label: "LoRA installs", routable: true },
  { id: "lora.browse", label: "LoRA browsing", routable: true },
  { id: "route.test", label: "Route tests", routable: true },
  { id: "browser.session", label: "Browser sessions", routable: true },
  { id: "notify", label: "Notifications", routable: true },
] as const;

export type EgressPurpose = (typeof EGRESS_PURPOSES)[number];

/** True when the id is a declared purpose. */
export function isPurpose(id: string): boolean {
  return EGRESS_PURPOSES.some((purpose) => purpose.id === id);
}

/** The reserved name meaning "no route, straight out". */
export const DIRECT = "direct";

/** A route name a person types: lowercase letters, digits and dashes, 1 to 31 characters. */
export function validRouteName(name: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,30}$/.test(name) && name !== DIRECT;
}

/** Lowercase ASCII (punycode) host without one trailing dot. Throws RangeError if unusable. */
export function normalizeHost(host: string): string {
  let value = host.trim().toLowerCase();
  if (value.endsWith(".")) value = value.slice(0, -1);
  if (value === "") throw new RangeError("That host name is empty. Enter a host like example.com.");
  // The URL parser is lenient about path characters; a host may not contain them.
  if (/[\s/?#@:%\\[\]]/.test(value) && !value.startsWith("[")) {
    throw new RangeError(`That is not a usable host name: ${host}`);
  }
  let hostname: string;
  try {
    hostname = new URL(`http://${value}`).hostname;
  } catch {
    throw new RangeError(`That is not a usable host name: ${host}`);
  }
  if (hostname === "") throw new RangeError(`That is not a usable host name: ${host}`);
  return hostname;
}

/** An exact host, or *.suffix where the suffix has at least one dot and no further star. */
export function validHostPattern(pattern: string): boolean {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(2);
    if (!suffix.includes(".") || suffix.includes("*")) return false;
    return hostIsUsable(suffix);
  }
  if (pattern.includes("*")) return false;
  return hostIsUsable(pattern);
}

function hostIsUsable(host: string): boolean {
  try {
    normalizeHost(host);
    return true;
  } catch {
    return false;
  }
}

/** How a pattern matches a host: exact, suffix, or not at all. */
export function hostMatches(pattern: string, host: string): "exact" | "suffix" | null {
  let hostName: string;
  let patternName: string;
  try {
    hostName = normalizeHost(host);
  } catch {
    return null;
  }
  if (pattern.startsWith("*.")) {
    let suffix: string;
    try {
      suffix = normalizeHost(pattern.slice(2));
    } catch {
      return null;
    }
    return hostName.endsWith(`.${suffix}`) ? "suffix" : null;
  }
  try {
    patternName = normalizeHost(pattern);
  } catch {
    return null;
  }
  return hostName === patternName ? "exact" : null;
}

const UNSUPPORTED_PROXY_MESSAGE =
  "Only HTTP proxies work today. Use the proxy's HTTP port (8888 on gluetun).";
const LOGIN_IN_URL_MESSAGE =
  "Put the proxy's user name and password in the login fields, not in the address.";
const NOT_A_WEB_ADDRESS_MESSAGE =
  "That is not a web address. Use the form http://192.0.2.10:8888.";

/** Why a proxy address is unusable, or null when it is. */
export function routeUrlProblem(
  url: string,
): null | { code: "unsupported_proxy" | "invalid_route"; message: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { code: "invalid_route", message: NOT_A_WEB_ADDRESS_MESSAGE };
  }
  if (parsed.protocol === "socks5:" || parsed.protocol === "socks5h:" || parsed.protocol === "socks4:") {
    return { code: "unsupported_proxy", message: UNSUPPORTED_PROXY_MESSAGE };
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.hostname === "") {
    return { code: "invalid_route", message: NOT_A_WEB_ADDRESS_MESSAGE };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { code: "invalid_route", message: LOGIN_IN_URL_MESSAGE };
  }
  return null;
}

export const EgressRouteSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.literal("http"),
  url: z.string(),
  has_login: z.boolean(),
  exit_hint: z.string(),
  paused: z.boolean(),
});
export type EgressRoute = z.infer<typeof EgressRouteSchema>;

export const EgressRuleSchema = z.object({
  match: z.union([
    z.object({ kind: z.literal("default") }),
    z.object({ kind: z.literal("purpose"), purpose: z.string() }),
    z.object({ kind: z.literal("host"), pattern: z.string() }),
  ]),
  route: z.string(),
  strict: z.boolean(),
});
export type EgressRule = z.infer<typeof EgressRuleSchema>;

export type EgressErrorCode =
  | "unknown_route"
  | "route_paused"
  | "route_down"
  | "route_login_refused"
  | "route_in_use"
  | "egress_locked"
  | "private_target"
  | "unsupported_proxy"
  | "unknown_purpose"
  | "redirect_refused"
  | "download_too_large"
  | "no_space"
  | "invalid_route"
  | "service_stopped"
  | "service_cap";

const EGRESS_ERROR_STATUS: Record<EgressErrorCode, number> = {
  unknown_route: 422,
  route_paused: 409,
  route_down: 503,
  route_login_refused: 503,
  route_in_use: 409,
  egress_locked: 422,
  private_target: 422,
  unsupported_proxy: 422,
  unknown_purpose: 422,
  redirect_refused: 502,
  download_too_large: 507,
  no_space: 507,
  invalid_route: 422,
  service_stopped: 429,
  service_cap: 429,
};

export interface EgressErrorVars {
  name?: string;
  count?: number | string;
  purpose?: string;
  limit?: string;
  message?: string;
}

function refusalMessage(code: EgressErrorCode, vars: EgressErrorVars): string {
  switch (code) {
    case "unknown_route":
      return `No route is named ${vars.name ?? ""}, so nothing was sent. Pick a route from Network routes, or send \`direct\`.`;
    case "route_paused":
      return `The route ${vars.name ?? ""} is paused, so nothing was sent. Resume it in Network routes or pick another route.`;
    case "route_down":
      return `The route ${vars.name ?? ""} does not answer, so nothing was sent and no direct connection was tried. Check that its proxy is running, then press Test.`;
    case "route_login_refused":
      return `The proxy for ${vars.name ?? ""} refused the login. Enter its user name and password again in Network routes.`;
    case "route_in_use":
      return `${vars.name ?? ""} is used by ${vars.count ?? ""} rules. Move those rules to another route or to direct, then delete it.`;
    case "egress_locked":
      return `${vars.purpose ?? ""} must use ${vars.name ?? ""} because that rule is strict. Send no route, or change the rule.`;
    case "private_target":
      return "That address is inside the home network. The Stack does not send home-network addresses through a route.";
    case "unsupported_proxy":
      return UNSUPPORTED_PROXY_MESSAGE;
    case "unknown_purpose":
      return `No purpose is named ${vars.purpose ?? ""}. Read the list at \`/stack/v1/egress/purposes\`.`;
    case "redirect_refused":
      return "The site redirected to an address the Stack does not fetch. Nothing more was sent.";
    case "download_too_large":
      return `The file is larger than the ${vars.limit ?? ""} limit. Raise the limit in Settings or send \`max_bytes\`.`;
    case "no_space":
      return "This computer has too little free space for the file. Free some space and try again.";
    case "invalid_route":
      return NOT_A_WEB_ADDRESS_MESSAGE;
    case "service_stopped":
    case "service_cap":
      return vars.message ?? "The service is temporarily unavailable. Wait before trying again.";
  }
}

/** A refusal in plain words: what went wrong, then what to do. */
export class EgressError extends Error {
  code: EgressErrorCode;
  status: number;

  constructor(code: EgressErrorCode, vars: EgressErrorVars = {}) {
    super(vars.message ?? refusalMessage(code, vars));
    this.name = "EgressError";
    this.code = code;
    this.status = EGRESS_ERROR_STATUS[code];
  }
}

/** Build a refusal with the plan's exact message and status. */
export function egressError(code: EgressErrorCode, vars: EgressErrorVars = {}): EgressError {
  return new EgressError(code, vars);
}
