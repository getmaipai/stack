// SELF-UPDATE-01: the Stack's own release, as routes. Who may call is decided before these run (lib/adminGuard.ts: Home's token or an
// admin session). The work is in lib/selfUpdate.ts and scripts/install.sh.
import { createRoute, z } from "@hono/zod-openapi";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { applySelfUpdate, checkSelfUpdate, rollbackSelfUpdate, SelfUpdateError, selfUpdateState } from "@/lib/selfUpdate";

const Run = z.object({ state: z.enum(["idle", "running", "updated", "rolled_back", "failed"]), action: z.enum(["update", "rollback"]).nullable(), from: z.string().nullable(), to: z.string().nullable(), started_at: z.string().nullable(), message: z.string().nullable() });
const State = z.object({
  managed: z.boolean(), managed_reason: z.string().nullable(), checks_enabled: z.boolean(),
  installed: z.string(), available: z.string().nullable(), available_since: z.string().nullable(), last_checked: z.string().nullable(), previous: z.string().nullable(), run: Run,
});
const Fail = z.object({ error: z.string(), code: z.string() });
const failure = (description: string) => ({ content: { "application/json": { schema: Fail } }, description });
const ok = (description: string) => ({ content: { "application/json": { schema: State } }, description });

const stateRoute = createRoute({ method: "get", path: "/", tags: ["Updates"], summary: "The Stack's own version: installed, available, last checked, go back", responses: { 200: ok("Starts no work and sends nothing.") } });
const checkRoute = createRoute({
  method: "post", path: "/check", tags: ["Updates"], summary: "Read the newest Stack release now (only when update checks are on)",
  request: { body: { required: false, content: { "application/json": { schema: z.object({ force: z.boolean().optional() }) } } } },
  responses: { 200: ok("The state after the check. Without `force` a check made in the last 12 hours is not repeated.") },
});
const applyRoute = createRoute({
  method: "post", path: "/apply", tags: ["Updates"], summary: "Update the Stack to the release the last check found",
  description: "Runs the installer's own update (download, checksum, swap, restart, health check, automatic go-back) in a process that outlives the Stack. Answers 202 at once; the Stack restarts about a minute later. Poll `GET /stack/v1/self-update` (`run.state`) or `/healthz`.",
  request: { body: { content: { "application/json": { schema: z.object({ tag: z.string() }) } } } },
  responses: { 202: ok("The update was started."), 400: failure("The tag is not a release name, or is not the newer release this Stack found."), 409: failure("This Stack was not installed by its own installer, or an update is already running.") },
});
const rollbackRoute = createRoute({
  method: "post", path: "/rollback", tags: ["Updates"], summary: "Go back to the build kept before the last update",
  responses: { 202: ok("The go-back was started."), 409: failure("There is no earlier build, this Stack cannot update itself, or an update is running.") },
});

const status = (error: SelfUpdateError) => (error.code === "bad_tag" || error.code === "unknown_tag" ? 400 : 409) as 400 | 409;

export const selfUpdateRoutes = apiRouter<AppEnv>();
selfUpdateRoutes.openapi(stateRoute, (c) => c.json(selfUpdateState(), 200));
selfUpdateRoutes.openapi(checkRoute, async (c) => {
  const body = await c.req.json().catch(() => ({})) as { force?: boolean };
  await checkSelfUpdate({ force: body.force === true });
  return c.json(selfUpdateState(), 200);
});
selfUpdateRoutes.openapi(applyRoute, (c) => {
  try { applySelfUpdate(c.req.valid("json").tag); return c.json(selfUpdateState(), 202); }
  catch (error) { if (error instanceof SelfUpdateError) return c.json({ error: error.message, code: error.code }, status(error)); throw error; }
});
selfUpdateRoutes.openapi(rollbackRoute, (c) => {
  try { rollbackSelfUpdate(); return c.json(selfUpdateState(), 202); }
  catch (error) { if (error instanceof SelfUpdateError) return c.json({ error: error.message, code: error.code }, 409); throw error; }
});
