// STACK-WATCH-01: the media watch routes. A watch is a podcast feed the Stack polls and analyses on its own schedule; it is keyed by the
// feed address alone (no people, no per-person settings). Home registers the address and reads state by it. Behind the same request guard
// as every other /stack/v1 route.
import { createRoute, z } from "@hono/zod-openapi";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { checkWatchNow, deleteWatch, listWatches, registerWatch, retryEpisode, updateWatch, watchDetail, watchDetailByFeed, WATCH_INTERVALS } from "@/watches/service";

const Interval = z.union([z.literal(30), z.literal(60), z.literal(360), z.literal(1440)]).openapi({ description: `Minutes between checks: ${WATCH_INTERVALS.join(", ")}.` });
const WatchSchema = z.object({
  id: z.string(), feedUrl: z.string(), intervalMin: z.number(), enabled: z.boolean(), lastCheckedAt: z.string().nullable(), nextCheckAt: z.string(),
  state: z.enum(["idle", "checking", "backoff"]), failCount: z.number().int(), lastError: z.string().nullable(), title: z.string().optional(),
}).openapi("MediaWatch");
const EpisodeSchema = z.object({
  guid: z.string(), enclosureUrl: z.string(), title: z.string(), publishedAt: z.string().nullable(),
  state: z.enum(["queued", "downloading", "transcribing", "detecting", "ready", "failed", "skipped"]),
  percent: z.number().int().min(0).max(100).nullable().openapi({ description: "Progress within the current step; null when the step reports none." }),
  fileSha256: z.string().nullable().openapi({ description: "Set when the state is ready: GET /stack/v1/segments/{sha256} then works." }),
  reason: z.string().nullable(), fix: z.object({ label: z.string(), action: z.string() }).nullable(), updatedAt: z.string(),
}).openapi("MediaWatchEpisode");
const DetailSchema = z.object({ watch: WatchSchema, episodes: z.array(EpisodeSchema) });
const error = z.object({ error: z.string() });
const id = z.object({ id: z.string().min(1) });
const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ content: { "application/json": { schema } }, description });

const create = createRoute({ method: "post", path: "/", tags: ["Media watches"], summary: "Watch a podcast feed (idempotent by feed address)", request: { body: { content: { "application/json": { schema: z.object({ feedUrl: z.string().min(1), intervalMin: Interval.optional(), backfill: z.number().int().min(0).max(10).optional().openapi({ description: "Newest episodes analysed on the first check (default 1). Older ones are recorded as skipped." }), userAgent: z.string().min(1).max(256).optional() }).strict() } } } }, responses: { 200: json(z.object({ watch: WatchSchema }), "The watch, new or already registered."), 422: json(error, "The feed address cannot be watched.") } });
const list = createRoute({ method: "get", path: "/", tags: ["Media watches"], summary: "List the watches", responses: { 200: json(z.object({ watches: z.array(WatchSchema) }), "Every watch.") } });
const byFeed = createRoute({ method: "get", path: "/status", tags: ["Media watches"], summary: "A watch and its newest episodes, by feed address", request: { query: z.object({ feedUrl: z.string().min(1) }) }, responses: { 200: json(DetailSchema, "The watch, its newest 50 episodes, and every older episode the Stack was asked to work on (queued, running, ready or failed)."), 404: json(error, "No watch for that feed address.") } });
const detail = createRoute({ method: "get", path: "/{id}", tags: ["Media watches"], summary: "A watch and its newest episodes", request: { params: id }, responses: { 200: json(DetailSchema, "The watch, its newest 50 episodes, and every older episode the Stack was asked to work on (queued, running, ready or failed)."), 404: json(error, "No such watch.") } });
const patch = createRoute({ method: "patch", path: "/{id}", tags: ["Media watches"], summary: "Change a watch's interval or switch it on or off", request: { params: id, body: { content: { "application/json": { schema: z.object({ intervalMin: Interval.optional(), enabled: z.boolean().optional() }).strict() } } } }, responses: { 200: json(z.object({ watch: WatchSchema }), "The updated watch."), 404: json(error, "No such watch.") } });
const del = createRoute({ method: "delete", path: "/{id}", tags: ["Media watches"], summary: "Stop watching a feed", description: "Stops polling, cancels the running job and forgets the episode rows. Segment records by file hash stay.", request: { params: id }, responses: { 200: json(z.object({ deleted: z.literal(true) }), "Deleted."), 404: json(error, "No such watch.") } });
const check = createRoute({ method: "post", path: "/{id}/check", tags: ["Media watches"], summary: "Check the feed now", description: "Starts a check in the background. While a check is already running the running state is returned instead of starting a second one.", request: { params: id }, responses: { 202: json(z.object({ watch: WatchSchema }), "The check started or is already running."), 404: json(error, "No such watch."), 409: json(error, "The watch is paused or watching is switched off.") } });
const retry = createRoute({ method: "post", path: "/{id}/episodes/retry", tags: ["Media watches"], summary: "Try a failed episode again, add one the feed no longer lists when enclosureUrl is sent, start one that was left aside, or fetch again a finished one whose stored audio was removed", request: { params: id, body: { content: { "application/json": { schema: z.object({ guid: z.string().min(1), enclosureUrl: z.string().min(1).optional(), title: z.string().optional() }).strict() } } } }, responses: { 200: json(z.object({ episode: EpisodeSchema }), "The episode is back in the queue."), 404: json(error, "No such watch or episode."), 409: json(error, "The episode is already waiting, running or finished.") } });

export const watchesRoutes = apiRouter<AppEnv>();
watchesRoutes.openapi(create, (c) => {
  const body = c.req.valid("json");
  try { return c.json({ watch: registerWatch(body) }, 200); } catch (e) { return c.json({ error: e instanceof Error ? e.message : "That feed address cannot be watched. Check the address." }, 422); }
});
watchesRoutes.openapi(list, (c) => c.json({ watches: listWatches() }, 200));
// Declared before /{id} so "status" is never read as an id.
watchesRoutes.openapi(byFeed, (c) => { const found = watchDetailByFeed(c.req.valid("query").feedUrl); return found ? c.json(found, 200) : c.json({ error: "No watch exists for that feed address. Register it with POST /stack/v1/watches." }, 404); });
watchesRoutes.openapi(detail, (c) => { const found = watchDetail(c.req.valid("param").id); return found ? c.json(found, 200) : c.json({ error: "No such watch. It may have been deleted; list the watches to see what exists." }, 404); });
watchesRoutes.openapi(patch, (c) => { const watch = updateWatch(c.req.valid("param").id, c.req.valid("json")); return watch ? c.json({ watch }, 200) : c.json({ error: "No such watch. It may have been deleted; list the watches to see what exists." }, 404); });
watchesRoutes.openapi(del, (c) => deleteWatch(c.req.valid("param").id) ? c.json({ deleted: true as const }, 200) : c.json({ error: "No such watch. It may already have been deleted." }, 404));
watchesRoutes.openapi(check, (c) => {
  const outcome = checkWatchNow(c.req.valid("param").id);
  if (outcome.ok) return c.json({ watch: outcome.watch }, 202);
  if (outcome.code === "not_found") return c.json({ error: "No such watch. It may have been deleted; list the watches to see what exists." }, 404);
  return c.json({ error: outcome.code === "paused" ? "This watch is paused. Switch it on (PATCH enabled: true) and check again." : "Podcast watching is switched off in the Stack settings (stack.watches.enabled). Switch it on and check again." }, 409);
});
watchesRoutes.openapi(retry, (c) => {
  const outcome = retryEpisode(c.req.valid("param").id, c.req.valid("json").guid, c.req.valid("json"));
  if (outcome.ok) return c.json({ episode: outcome.episode }, 200);
  if (outcome.code === "not_failed") return c.json({ error: "Only an episode that failed or was left aside can be started again. This one is waiting, running or finished." }, 409);
  return c.json({ error: outcome.code === "not_found" ? "No such watch. It may have been deleted; list the watches to see what exists." : "No such episode on this watch. Read the watch to see its episodes." }, 404);
});
