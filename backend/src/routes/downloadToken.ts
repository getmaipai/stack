// GATED-DL-01: a model download the host refused because the file is gated. `GET` lists the installs waiting for a token; `POST` saves the
// Hugging Face access token (the existing encrypted setting `stack.updates.hf_token`) and starts those installs again. The token is never
// returned, logged or put in an error. Who may call is decided before these routes run: Home's token or a signed-in admin; an app key cannot.
import { createRoute, z } from "@hono/zod-openapi";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { listGated, retryGated } from "@/lib/gatedDownloads";
import { settingValues, updateSettings } from "@/settings";
import { auditAction, remoteOf, sourceOf } from "@/lib/adminActions";

const Fail = z.object({ error: z.string(), code: z.string() });
const Gated = z.object({ id: z.string(), label: z.string(), host: z.string(), message: z.string() });
const TokenBody = z.object({ token: z.string() }).strict();

const listRoute = createRoute({ method: "get", path: "/gated", tags: ["Downloads"], summary: "Downloads waiting for a Hugging Face access token", responses: { 200: { content: { "application/json": { schema: z.object({ gated: z.array(Gated), has_token: z.boolean() }) } }, description: "Each refused install with the sentence to show; `has_token` says whether a token is already saved (never the token)." } } });
const saveRoute = createRoute({
  method: "post", path: "/token", tags: ["Downloads"], summary: "Save the Hugging Face access token and download again",
  description: "Writes `stack.updates.hf_token` (stored encrypted, used only for the model host) and starts every waiting install again.",
  request: { body: { content: { "application/json": { schema: TokenBody } } } },
  responses: { 200: { content: { "application/json": { schema: z.object({ ok: z.literal(true), started: z.array(z.string()), failed: z.array(z.object({ id: z.string(), error: z.string() })) }) } }, description: "Saved; the listed installs started again." }, 400: { content: { "application/json": { schema: Fail } }, description: "The token is empty or has spaces in it." } },
});

export const downloadTokenRoutes = apiRouter<AppEnv>();
downloadTokenRoutes.openapi(listRoute, (c) => c.json({ gated: listGated(), has_token: String(settingValues()["stack.updates.hf_token"] ?? "") !== "" }, 200));
downloadTokenRoutes.openapi(saveRoute, async (c) => {
  const token = c.req.valid("json").token.trim();
  if (token === "" || /\s/.test(token) || token.length > 300) return c.json({ error: "That does not look like an access token. Copy the whole token from your Hugging Face settings and paste it again.", code: "token_not_usable" }, 400);
  updateSettings({ "stack.updates.hf_token": token });
  auditAction("download_token.saved", sourceOf(c), remoteOf(c), { host: "huggingface.co" });
  c.header("cache-control", "no-store");
  const retried = await retryGated();
  return c.json({ ok: true as const, ...retried }, 200);
});
