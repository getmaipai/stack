// MODES-STACK-02: the per-feature mode records over HTTP. Each feature runs in
// normal or max; max is one real swap shared by chat and coding, so the routes
// report who holds it and when it is released. Unknown features, bad bodies and
// unusable switches get a plain sentence, never a stack trace.
import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { apiRouter, ErrorSchema } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import {
  FEATURES, LEVELS, getFeatureMode, listFeatureModes, releaseFeatureMode, setFeatureLevel, setFeatureMode, touchFeatureMode,
  type Feature, type FeatureModeRecord,
} from "@/lib/featureModes";

const Mode = z.enum(["normal", "max"]);
const LevelEnum = z.enum(LEVELS);
/** The idle time the library accepts, checked here so a bad one answers 400. */
const GRACE_ERROR = "The idle time must be between 1 minute and 8 hours.";
const MIN_GRACE_MS = 60_000, MAX_GRACE_MS = 28_800_000;

/** One feature's record: what it runs now, where it is going, who holds Max and when it lets go. */
const ModeRecord = z.object({
  feature: z.enum(FEATURES), modes: z.array(Mode), mode: Mode, target: Mode,
  state: z.enum(["stable", "switching", "failed"]), held_by: z.string(), since: z.number(),
  grace_ms: z.number(), releases_at: z.number().nullable(), pinned: z.boolean(),
  pin: z.object({ level: LevelEnum, set_by: z.string(), since: z.number() }).nullable(),
  level: LevelEnum, levels: z.array(LevelEnum), enforced: z.boolean(), enforced_note: z.string().nullable(),
  reason: z.string().nullable(), max_available: z.boolean(), max_unavailable_reason: z.string().nullable(),
}).openapi("FeatureModeRecord");
const Body = z.object({
  /** Either `level` (reduced, standard, boost, max) or the older `mode` (normal, max). */
  level: LevelEnum.optional(),
  mode: Mode.optional(),
  held_by: z.string().min(1).max(80),
  pinned: z.boolean().optional(),
  grace_ms: z.number().int(GRACE_ERROR).min(MIN_GRACE_MS, GRACE_ERROR).max(MAX_GRACE_MS, GRACE_ERROR).optional(),
});
const TouchBody = z.object({
  in_flight: z.number().int("The in-flight count must be a whole number.").min(0, "The in-flight count cannot be negative.").optional(),
});
const featureParam = z.object({ feature: z.string() });
const ok = (description: string) => ({ content: { "application/json": { schema: ModeRecord } }, description });

const listRoute = createRoute({
  method: "get", path: "/modes", tags: ["Modes"], summary: "Every feature and the mode it runs in",
  responses: { 200: { content: { "application/json": { schema: z.object({ modes: z.array(ModeRecord) }) } }, description: "One record per feature, in feature order." } },
});
const getRoute = createRoute({
  method: "get", path: "/modes/{feature}", tags: ["Modes"], summary: "One feature and the mode it runs in",
  request: { params: featureParam },
  responses: { 200: ok("The record for that feature."), 404: { content: { "application/json": { schema: ErrorSchema } }, description: "No such feature." } },
});
const putRoute = createRoute({
  method: "put", path: "/modes/{feature}", tags: ["Modes"], summary: "Set a feature to a level, or pin it there",
  request: { params: featureParam, body: { content: { "application/json": { schema: Body } } } },
  responses: {
    200: ok("The record after the change."),
    400: { content: { "application/json": { schema: ErrorSchema } }, description: "The level or the idle time is not usable." },
    404: { content: { "application/json": { schema: ErrorSchema } }, description: "No such feature." },
    409: { content: { "application/json": { schema: ErrorSchema } }, description: "No switch for this feature, the shared switch is held elsewhere, or the switch failed." },
  },
});
const touchRoute = createRoute({
  method: "post", path: "/modes/{feature}/touch", tags: ["Modes"], summary: "Keep a feature's Max on while it is in use",
  request: { params: featureParam, body: { content: { "application/json": { schema: TouchBody } } } },
  responses: {
    200: ok("The record after the touch."),
    400: { content: { "application/json": { schema: ErrorSchema } }, description: "The in-flight count is not a whole number of requests." },
    404: { content: { "application/json": { schema: ErrorSchema } }, description: "No such feature." },
  },
});
const deleteRoute = createRoute({
  method: "delete", path: "/modes/{feature}", tags: ["Modes"], summary: "Release a feature back to normal now",
  request: { params: featureParam },
  responses: {
    200: ok("The record after the release."),
    404: { content: { "application/json": { schema: ErrorSchema } }, description: "No such feature." },
    409: { content: { "application/json": { schema: ErrorSchema } }, description: "The shared switch is held elsewhere, or the switch failed." },
  },
});

const isFeature = (value: string): value is Feature => (FEATURES as readonly string[]).includes(value);
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** No such feature: the sentence the library threw, at 404. */
const unknownFeature = (c: Context, err: unknown) => c.json({ error: message(err) }, 404);
/** An unusable idle time is a 400; a switch that is missing, held elsewhere or broken is a 409. */
const refused = (c: Context, err: unknown) => {
  const text = message(err);
  return text === GRACE_ERROR || / has no [a-z]+ level\./.test(text) ? c.json({ error: text }, 400) : c.json({ error: text }, 409);
};
type Row = z.infer<typeof ModeRecord>;
/** The record as plain data, so the response is exactly what the library returned. */
const row = (record: FeatureModeRecord): Row => JSON.parse(JSON.stringify(record)) as Row;

export const featureModesRoutes = apiRouter<AppEnv>();
featureModesRoutes.openapi(listRoute, (c) => c.json({ modes: listFeatureModes() }, 200));
featureModesRoutes.openapi(getRoute, (c) => {
  const { feature } = c.req.valid("param");
  try { return c.json(row(getFeatureMode(feature as Feature)), 200); } catch (err) { return unknownFeature(c, err); }
});
featureModesRoutes.openapi(putRoute, async (c) => {
  const { feature } = c.req.valid("param");
  const body = c.req.valid("json");
  const level = body.level ?? (body.mode === "max" ? "max" : body.mode === "normal" ? "standard" : undefined);
  if (!level) return c.json({ error: "Send a level (reduced, standard, boost or max)." }, 400);
  try {
    // The older `mode: max` keeps its own answer for a feature with no switch (409 with the reason); `level` is checked against the levels offered.
    const record = body.level === undefined && body.mode === "max"
      ? await setFeatureMode(feature as Feature, "max", { held_by: body.held_by, pinned: body.pinned, grace_ms: body.grace_ms })
      : await setFeatureLevel(feature as Feature, level, { held_by: body.held_by, pinned: body.pinned, grace_ms: body.grace_ms });
    return c.json(row(record), 200);
  } catch (err) { return isFeature(feature) ? refused(c, err) : unknownFeature(c, err); }
});
featureModesRoutes.openapi(touchRoute, (c) => {
  const { feature } = c.req.valid("param");
  const body = c.req.valid("json") as { in_flight?: number };
  try { return c.json(row(touchFeatureMode(feature as Feature, { inFlight: body.in_flight })), 200); }
  catch (err) { return unknownFeature(c, err); }
});
featureModesRoutes.openapi(deleteRoute, async (c) => {
  const { feature } = c.req.valid("param");
  try { return c.json(row(await releaseFeatureMode(feature as Feature)), 200); }
  catch (err) { return isFeature(feature) ? c.json({ error: message(err) }, 409) : unknownFeature(c, err); }
});
