// DATA-LOCATION-STACK: the Stack's data classes, where each is now, and a
// move of one of them, for Home's Storage page (home docs/dev.md
// "DATA-LOCATION", "The Stack" under (c)). The move runs in the background;
// its progress is the record's `move` field on the locations route.
import { createRoute, z } from "@hono/zod-openapi";
import { apiRouter } from "@maipai/core/src/openapi";
import { DataClass } from "@maipai/spec/gen/ts/data-class.js";
import type { AppEnv } from "@/types";
import { DATA_CLASSES } from "@/lib/dataClasses";
import { stackLocations } from "@/lib/paths";
import { describeLocations, preflightStackMove, runStackMove, type StackLocationsView } from "@/lib/dataMove";
import { recheckClasses } from "@/lib/dataHealth";

const ClassRow = z.object({
  id: z.string(), title: z.string(), help: z.string(), level: z.string(), path: z.string(), source: z.enum(["env", "record", "default"]),
  generation: z.number().int(), available: z.boolean(), reason: z.string().nullable(), move: z.string(), refetch: z.boolean(),
});
const LocationsSchema = z.object({
  recorded: z.boolean().openapi({ description: "Whether the Stack has written its location record yet (it does on its first start with this version)." }),
  record_path: z.string(), root: z.string(), classes: z.array(ClassRow),
  move: z.unknown().openapi({ description: "The move in progress or the last one, as the record holds it (spec DataLocation.move), or null." }),
  running: z.boolean(), last_error: z.string().nullable(),
  restart_needed: z.boolean().openapi({ description: "A move switched a class; engines use the new folder from the Stack's next start." }),
});
const MoveBody = z.object({ class: z.string().openapi({ example: "stack-models" }), to: z.string().openapi({ example: "/Volumes/Big/MaiPai/stack/models" }) });

const classesRoute = createRoute({ method: "get", path: "/storage/classes", tags: ["Storage"], summary: "The Stack's data classes", responses: { 200: { content: { "application/json": { schema: z.object({ classes: z.array(DataClass) }) } }, description: "Every class the Stack declares, in the spec's DataClass shape." } } });
const locationsRoute = createRoute({ method: "get", path: "/storage/locations", tags: ["Storage"], summary: "Where each of the Stack's data classes is now", responses: { 200: { content: { "application/json": { schema: LocationsSchema } }, description: "Each class's folder, whether it is usable, and the move in progress." } } });
const moveRoute = createRoute({
  method: "post", path: "/storage/move", tags: ["Storage"], summary: "Move one of the Stack's data classes to another folder",
  request: { body: { content: { "application/json": { schema: MoveBody } } } },
  responses: {
    202: { content: { "application/json": { schema: z.object({ class: z.string(), from: z.string(), to: z.string(), bytes: z.number() }) } }, description: "The move started; follow it on the locations route." },
    409: { content: { "application/json": { schema: z.object({ error: z.string(), problems: z.array(z.string()) }) } }, description: "Refused before anything was touched, with each reason." },
  },
});

let running = false;
let lastError: string | null = null;
let restartNeeded = false;

function view(): StackLocationsView & { running: boolean; last_error: string | null; restart_needed: boolean } {
  return { ...describeLocations(stackLocations), running, last_error: lastError, restart_needed: restartNeeded };
}

export const storageLocationRoutes = apiRouter<AppEnv>();
storageLocationRoutes.openapi(classesRoute, (c) => c.json({ classes: DATA_CLASSES }, 200));
storageLocationRoutes.openapi(locationsRoute, (c) => c.json(view(), 200));
storageLocationRoutes.openapi(moveRoute, (c) => {
  const body = c.req.valid("json");
  if (running) return c.json({ error: "Another move is running. Wait for it to finish.", problems: ["Another move is running."] }, 409);
  const pre = preflightStackMove(stackLocations, { classId: body.class, to: body.to });
  if (!pre.ok) return c.json({ error: "The move was refused. Nothing was changed.", problems: pre.problems }, 409);
  running = true; lastError = null;
  void runStackMove(stackLocations, { classId: body.class, to: body.to })
    .then((result) => { restartNeeded = restartNeeded || result.restartNeeded; })
    .catch((error: unknown) => { lastError = error instanceof Error ? error.message : String(error); })
    .finally(() => { running = false; try { recheckClasses(stackLocations); } catch { /* the 30-second watch checks again */ } });
  return c.json({ class: pre.classId, from: pre.from, to: pre.to, bytes: pre.bytes }, 202);
});
