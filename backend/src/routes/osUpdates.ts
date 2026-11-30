// OS-UPDATES-01: the operating system's pending updates as routes. Who may call is decided before these run (lib/adminGuard.ts).
import { createRoute, z } from "@hono/zod-openapi";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { applyOsUpdates, checkOsUpdates, history, osUpdatesState, OsUpdateError } from "@/osupdates/service";

const Item = z.object({ name: z.string(), from: z.string().nullable(), to: z.string(), security: z.boolean() });
const Run = z.object({ state: z.enum(["idle", "running", "done", "failed"]), action: z.enum(["check", "apply"]).nullable(), started_at: z.string().nullable(), finished_at: z.string().nullable(), message: z.string().nullable() });
const State = z.object({
  supported: z.boolean(), reason: z.string().nullable(), provider: z.string().nullable(), checked: z.boolean(), checked_at: z.string().nullable(), list_refreshed_at: z.string().nullable(),
  pending: z.array(Item), security_count: z.number(), reboot_required: z.boolean(), reboot_reasons: z.array(z.string()),
  can_apply: z.boolean(), apply_blocked: z.string().nullable(), apply_setting: z.string(), reboot_allowed: z.boolean(), run: Run,
});
const Fail = z.object({ error: z.string(), code: z.string() });
const failure = (description: string) => ({ content: { "application/json": { schema: Fail } }, description });
const ok = (description: string) => ({ content: { "application/json": { schema: State } }, description });

const stateRoute = createRoute({ method: "get", path: "/", tags: ["OS updates"], summary: "Pending operating system updates, restart needed, last run", description: "A local read of the package manager's own state; sends nothing. On macOS the list is empty until Check now.", responses: { 200: ok("The state.") } });
const checkRoute = createRoute({ method: "post", path: "/check", tags: ["OS updates"], summary: "Refresh the update list now", description: "Linux: the root helper runs apt-get update against the computer's own mirrors. macOS: softwareupdate -l asks Apple. Installs nothing.", responses: { 200: ok("The state after the check."), 409: failure("Not available here, or a run is going.") } });
const applyRoute = createRoute({ method: "post", path: "/apply", tags: ["OS updates"], summary: "Install the pending updates", description: "Needs `stack.osupdates.apply` and the root helper. Answers 202 at once and runs in the background; poll `GET /`. Never restarts the computer.", responses: { 202: ok("Started."), 403: failure("Applying is off in Settings."), 409: failure("Not available here, blocked, or a run is going.") } });
const historyRoute = createRoute({ method: "get", path: "/history", tags: ["OS updates"], summary: "The last 20 checks and installs", responses: { 200: { content: { "application/json": { schema: z.object({ entries: z.array(z.object({ at: z.string(), action: z.enum(["check", "apply"]), ok: z.boolean(), pending_before: z.number(), message: z.string() })) }) } }, description: "Newest first." } } });

export const osUpdatesRoutes = apiRouter<AppEnv>();
osUpdatesRoutes.openapi(stateRoute, async (c) => c.json(await osUpdatesState(), 200));
osUpdatesRoutes.openapi(checkRoute, async (c) => {
  try { return c.json(await checkOsUpdates(), 200); }
  catch (error) { if (error instanceof OsUpdateError) return c.json({ error: error.message, code: error.code }, 409); throw error; }
});
osUpdatesRoutes.openapi(applyRoute, async (c) => {
  try { return c.json(await applyOsUpdates(), 202); }
  catch (error) { if (error instanceof OsUpdateError) return c.json({ error: error.message, code: error.code }, error.code === "not_allowed" ? 403 : 409); throw error; }
});
osUpdatesRoutes.openapi(historyRoute, (c) => c.json({ entries: history() }, 200));
