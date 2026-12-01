import { createRoute } from "@hono/zod-openapi";
import { StackActivity } from "@maipai/spec/stack/ts/stack-activity.js";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { activityNow } from "@/lib/activity";
import { fullViewAllowed } from "@/lib/adultView";

const activityRoute = createRoute({ method: "get", path: "/", tags: ["Status"], summary: "What the Stack is doing now: running, waiting and recent work, engines in memory and the computer (ACTIVITY-01)", responses: { 200: { content: { "application/json": { schema: StackActivity } }, description: "One read for the Activity screen. Jobs made for an adult audience show only kind, state, percent and place in line unless Home asks for the full view. A time left the Stack cannot know is null. Starts no work." } } });
export const activityRoutes = apiRouter<AppEnv>();
activityRoutes.openapi(activityRoute, (c) => c.json(activityNow(fullViewAllowed((n) => c.req.header(n))), 200));
