import { createRoute, z } from "@hono/zod-openapi";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { DeviceCodeError, __setDeviceCodeSenderForTests, pollDeviceCode, refreshAccount, revokeAccount, startDeviceCode } from "@/youtube/deviceCode";
import { __setYouTubeAccountRequestSenderForTests, listAccount, pushAccount, YouTubeAccountError } from "@/youtube/account";

const ErrorSchema = z.object({ error: z.string(), code: z.string() });
const Egress = z.string().optional();
export const youtubeAccountRoutes = apiRouter<AppEnv>();
export function __setYouTubeAccountForTests(send: Parameters<typeof __setDeviceCodeSenderForTests>[0] | null): void { __setDeviceCodeSenderForTests(send); __setYouTubeAccountRequestSenderForTests(send); }

function failure(c: any, error: unknown): Response {
  if (error instanceof DeviceCodeError) return c.json({ error: error.message, code: error.code }, error.status as any);
  if (error instanceof YouTubeAccountError) return c.json({ error: error.message, code: error.code }, error.status as any);
  if (error instanceof Error && error.name === "EgressError" && typeof (error as any).code === "string") return c.json({ error: error.message, code: (error as any).code }, (error as any).status ?? 503);
  const code = typeof (error as any)?.code === "string" ? (error as any).code : "account_link_failed";
  const status = (error as any)?.status === 400 ? 400 : (error as any)?.status === 422 ? 422 : 503;
  return c.json({ error: "YouTube account linking could not complete. Check the egress route and try again.", code }, status as any);
}

const device = createRoute({ method: "post", path: "/account/device", tags: ["YouTube account"], summary: "Start YouTube TV device authorization", request: { body: { content: { "application/json": { schema: z.object({ egress: Egress }) } } } }, responses: { 200: { content: { "application/json": { schema: z.object({ device_code: z.string(), user_code: z.string(), verification_url: z.string(), interval: z.number(), expires_in: z.number() }) } }, description: "Device authorization started" }, 503: { content: { "application/json": { schema: ErrorSchema } }, description: "Could not contact YouTube" } } });
youtubeAccountRoutes.openapi(device, async (c: any) => { try { return c.json(await startDeviceCode(c.req.valid("json").egress), 200); } catch (error) { return failure(c, error); } });

const poll = createRoute({ method: "post", path: "/account/poll", tags: ["YouTube account"], summary: "Poll YouTube TV device authorization", request: { body: { content: { "application/json": { schema: z.object({ device_code: z.string().min(1), egress: Egress }) } } } }, responses: { 200: { description: "Authorization state or linked tokens" }, 503: { content: { "application/json": { schema: ErrorSchema } }, description: "Could not contact YouTube" } } });
youtubeAccountRoutes.openapi(poll, async (c: any) => { try { return c.json(await pollDeviceCode(c.req.valid("json").device_code, c.req.valid("json").egress), 200); } catch (error) { return failure(c, error); } });

const refresh = createRoute({ method: "post", path: "/account/refresh", tags: ["YouTube account"], summary: "Refresh a YouTube access token", request: { body: { content: { "application/json": { schema: z.object({ refresh_token: z.string().min(1), egress: Egress }) } } } }, responses: { 200: { description: "Refreshed access token" }, 401: { content: { "application/json": { schema: ErrorSchema } }, description: "Refresh token expired or revoked" }, 503: { content: { "application/json": { schema: ErrorSchema } }, description: "Could not contact YouTube" } } });
youtubeAccountRoutes.openapi(refresh, async (c: any) => { try { return c.json(await refreshAccount(c.req.valid("json").refresh_token, c.req.valid("json").egress), 200); } catch (error) { return failure(c, error); } });

const revoke = createRoute({ method: "post", path: "/account/revoke", tags: ["YouTube account"], summary: "Revoke a YouTube token", request: { body: { content: { "application/json": { schema: z.object({ token: z.string().min(1), egress: Egress }) } } } }, responses: { 200: { content: { "application/json": { schema: z.object({ ok: z.literal(true) }) } }, description: "Token revoked" }, 503: { content: { "application/json": { schema: ErrorSchema } }, description: "Could not contact YouTube" } } });
youtubeAccountRoutes.openapi(revoke, async (c: any) => { try { return c.json(await revokeAccount(c.req.valid("json").token, c.req.valid("json").egress), 200); } catch (error) { return failure(c, error); } });

const itemSchema = z.object({ kind: z.enum(["channel", "video", "playlist"]), id: z.string(), title: z.string(), channel_id: z.string().optional(), channel_title: z.string().optional(), duration_seconds: z.number().optional(), set_video_id: z.string().optional() });
const listRoute = createRoute({ method: "post", path: "/account/list", tags: ["YouTube account"], summary: "List items from a linked YouTube account", request: { body: { content: { "application/json": { schema: z.object({ access_token: z.string().min(1), list: z.enum(["subscriptions", "watch_later", "liked", "playlists", "playlist"]), playlist_id: z.string().optional(), continuation: z.string().optional(), background: z.boolean().optional(), egress: Egress }) } } } }, responses: { 200: { content: { "application/json": { schema: z.object({ items: z.array(itemSchema), continuation: z.string().nullable(), complete: z.boolean() }) } }, description: "Parsed account list page" }, 401: { content: { "application/json": { schema: ErrorSchema } }, description: "The access token expired or was revoked" }, 429: { content: { "application/json": { schema: ErrorSchema } }, description: "The YouTube service wall refused the request" }, 502: { content: { "application/json": { schema: ErrorSchema } }, description: "YouTube returned an incomplete or unsuccessful response" } } });
youtubeAccountRoutes.openapi(listRoute, async (c: any) => { try { return c.json(await listAccount(c.req.valid("json")), 200); } catch (error) { return failure(c, error); } });

const pushRoute = createRoute({ method: "post", path: "/account/push", tags: ["YouTube account"], summary: "Change a linked YouTube account list or reaction", request: { body: { content: { "application/json": { schema: z.object({ access_token: z.string().min(1), action: z.enum(["subscribe", "unsubscribe", "like", "unlike", "watch_later_add", "watch_later_remove"]), id: z.string().min(1), background: z.boolean().optional(), egress: Egress }) } } } }, responses: { 200: { content: { "application/json": { schema: z.object({ ok: z.literal(true) }) } }, description: "YouTube confirmed the change" }, 401: { content: { "application/json": { schema: ErrorSchema } }, description: "The access token expired or was revoked" }, 429: { content: { "application/json": { schema: ErrorSchema } }, description: "The YouTube service wall refused the request" }, 502: { content: { "application/json": { schema: ErrorSchema } }, description: "YouTube did not confirm the change" } } });
youtubeAccountRoutes.openapi(pushRoute, async (c: any) => { try { return c.json(await pushAccount(c.req.valid("json")), 200); } catch (error) { return failure(c, error); } });
