import { egressFetch } from "@/egress/door";
import { loadForResolve } from "@/egress/store";
import { resolveEgress } from "@/egress/resolve";
import { DIRECT } from "@/egress/types";

const TV_URL = "https://www.youtube.com/tv";
const DEVICE_URL = "https://www.youtube.com/o/oauth2/device/code";
const TOKEN_URL = "https://www.youtube.com/o/oauth2/token";
const REVOKE_URL = "https://www.youtube.com/o/oauth2/revoke";
const SCOPE = "http://gdata.youtube.com https://www.googleapis.com/auth/youtube-paid-content";
const USER_AGENT = "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version (unlike Gecko)";

type Identity = { clientId: string; clientSecret: string };
type Sender = typeof egressFetch;
let cachedIdentity: Identity | null = null;
let identityWork: Promise<Identity> | null = null;
let injectedSend: Sender | null = null;

export class DeviceCodeError extends Error {
  constructor(readonly code: string, readonly status = 503, message = "YouTube account linking failed. Check the egress route and try again.") { super(message); }
}

export function __setDeviceCodeSenderForTests(send: Sender | null): void {
  injectedSend = send;
  cachedIdentity = null;
  identityWork = null;
}

function routeFor(egress?: string): string {
  const chosen = resolveEgress({ ...(egress === undefined ? {} : { call: egress }), purpose: "youtube", host: "www.youtube.com", ...loadForResolve() }).route;
  return chosen === DIRECT ? DIRECT : chosen.name;
}

async function send(route: string, url: string, method: string, headers: Record<string, string>, body?: string): Promise<Response> {
  return (injectedSend ?? egressFetch)("youtube", url, { egress: route, method, headers, ...(body === undefined ? {} : { body }), background: false, maxRedirects: 0 });
}

async function readResponse(response: Response): Promise<Record<string, unknown>> {
  try { return await response.json() as Record<string, unknown>; }
  catch { throw new DeviceCodeError("upstream_invalid", 502, "YouTube returned an unreadable account response. Try again later."); }
}

// The bundle names the id `clientId:"..."` and holds the secret as the next string, under a minified key.
function findIdentity(bundle: string): Identity {
  const found = /clientId:"([^"]+)",[^"]*?:"([^"]+)"/.exec(bundle);
  if (!found) throw new DeviceCodeError("identity_missing", 502, "YouTube did not provide a usable TV client identity. Try linking again later.");
  return { clientId: found[1]!, clientSecret: found[2]! };
}

async function scrapeIdentity(route: string): Promise<Identity> {
  const page = await send(route, TV_URL, "GET", { "user-agent": USER_AGENT });
  if (!page.ok) throw new DeviceCodeError("identity_unavailable", 502, "YouTube TV identity could not be loaded. Check the egress route and try again.");
  const html = await page.text();
  const source = /<script\b[^>]*\bid=["']base-js["'][^>]*\bsrc=["']([^"']+)["']/i.exec(html)?.[1]
    ?? /<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*\bid=["']base-js["']/i.exec(html)?.[1];
  if (!source) throw new DeviceCodeError("identity_missing", 502, "YouTube did not provide its TV client identity. Try linking again later.");
  const bundleUrl = new URL(source, TV_URL).toString();
  if (new URL(bundleUrl).hostname !== "www.youtube.com" || !bundleUrl.startsWith("https://")) throw new DeviceCodeError("identity_invalid", 502, "YouTube provided an unexpected TV identity address. Try linking again later.");
  const bundleResponse = await send(route, bundleUrl, "GET", { "user-agent": USER_AGENT });
  if (!bundleResponse.ok) throw new DeviceCodeError("identity_unavailable", 502, "YouTube TV identity could not be loaded. Check the egress route and try again.");
  return findIdentity(await bundleResponse.text());
}

function identity(route: string): Promise<Identity> {
  if (cachedIdentity) return Promise.resolve(cachedIdentity);
  if (!identityWork) identityWork = scrapeIdentity(route).then((value) => (cachedIdentity = value)).finally(() => { identityWork = null; });
  return identityWork;
}

function form(values: Record<string, string>): string { return new URLSearchParams(values).toString(); }

async function postForm(route: string, url: string, values: Record<string, string>): Promise<Record<string, unknown>> {
  const response = await send(route, url, "POST", { "content-type": "application/x-www-form-urlencoded" }, form(values));
  return readResponse(response);
}

async function withIdentityRetry<T>(route: string, work: (client: Identity) => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const client = await identity(route);
    try { return await work(client); }
    catch (error) {
      const code = (error as any)?.oauthCode;
      if (attempt === 0 && (code === "invalid_client" || code === "unauthorized_client")) { cachedIdentity = null; continue; }
      throw error;
    }
  }
  throw new DeviceCodeError("upstream_failed");
}

function upstreamError(data: Record<string, unknown>): DeviceCodeError {
  const raw = typeof data.error === "string" ? data.error : "upstream_failed";
  const error = new DeviceCodeError(raw === "invalid_grant" ? "expired" : raw, raw === "invalid_grant" ? 401 : 502,
    raw === "invalid_grant" ? "The refresh token expired or was revoked. Link the account again." : "YouTube rejected the account request. Try again or relink the account.");
  Object.defineProperty(error, "oauthCode", { value: raw });
  return error;
}

function assertOk(data: Record<string, unknown>): Record<string, unknown> {
  if (typeof data.error === "string") throw upstreamError(data);
  return data;
}

export async function startDeviceCode(egress?: string) {
  const route = routeFor(egress);
  return withIdentityRetry(route, async (client) => {
    const data = assertOk(await postForm(route, DEVICE_URL, { client_id: client.clientId, scope: SCOPE, device_id: crypto.randomUUID(), device_model: "ytlr::" }));
    return { device_code: data.device_code, user_code: data.user_code, verification_url: data.verification_url ?? data.verification_uri, interval: data.interval, expires_in: data.expires_in };
  });
}

export async function pollDeviceCode(deviceCode: string, egress?: string) {
  const route = routeFor(egress);
  try {
    return await withIdentityRetry(route, async (client) => {
      const data = await postForm(route, TOKEN_URL, { client_id: client.clientId, client_secret: client.clientSecret, code: deviceCode, grant_type: "http://oauth.net/grant_type/device/1.0" });
      if (typeof data.error === "string") {
        const status = ({ authorization_pending: "pending", slow_down: "slow_down", expired_token: "expired", access_denied: "denied" } as Record<string, string>)[data.error];
        if (status) return { status };
        throw upstreamError(data);
      }
      return { status: "linked", access_token: data.access_token, refresh_token: data.refresh_token, expires_in: data.expires_in };
    });
  } catch (error) { if ((error as any)?.code === "expired") return { status: "expired" }; throw error; }
}

export async function refreshAccount(refreshToken: string, egress?: string) {
  const route = routeFor(egress);
  return withIdentityRetry(route, async (client) => {
    const data = assertOk(await postForm(route, TOKEN_URL, { client_id: client.clientId, client_secret: client.clientSecret, refresh_token: refreshToken, grant_type: "refresh_token" }));
    return { access_token: data.access_token, expires_in: data.expires_in };
  });
}

export async function revokeAccount(token: string, egress?: string): Promise<{ ok: true }> {
  const route = routeFor(egress);
  const response = await send(route, REVOKE_URL, "POST", { "content-type": "application/x-www-form-urlencoded" }, form({ token }));
  if (!response.ok) throw new DeviceCodeError("revoke_failed", 502, "YouTube could not revoke this token. Try again.");
  return { ok: true };
}
