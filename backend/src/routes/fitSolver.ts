// The fit solver's routes (docs/plans/fit-solver-2026-11-30.md, phase 3): a preview that changes nothing and an apply that records the plan.
import { createRoute, z } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import { apiRouter, ErrorSchema } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { db } from "@/db";
import { meta } from "@/db/schema";
import { detectHardware } from "@/lib/hardware";
import { proposeProfile } from "@/profiles";
import { featureById, SOLVER_FEATURES } from "@/lib/fitRoles";
import { planForThisComputer, type FitView } from "@/lib/fitSolverRun";
import { readPicks, withPick, writePicks } from "@/lib/choicesStore";
import { emitWatchEvent } from "@/lib/events";
import { isRunOn } from "@/lib/runOn";
import { updateSettings } from "@/settings";
import { reportRunOn } from "@/lib/runOnReport";
import { fitWatcher } from "@/lib/fitWatch";
import { probeCards } from "@/lib/gpuProbe";

const Kind = z.enum(["internal", "external", "cpu"]);
const State = z.enum(["resident", "onDemand"]);
const RunOnChoice = z.string().refine(isRunOn, "Use auto, internal, external, cpu or device:<id>.").describe("auto, internal, external, cpu, or device:<id> for one named card.");
const RunOnView = z.object({
  feature: z.string(), role: z.string(), label: z.string(), value: RunOnChoice,
  options: z.array(z.object({ value: RunOnChoice, label: z.string() })).describe("The choices that make sense on this computer, Automatic first."),
  unmet: z.object({ got_device_id: z.string().nullable(), reason: z.string() }).nullable().describe("Set when the choice could not be kept: where the feature runs instead (null: it does not run) and why."),
  acknowledged: z.boolean(), critical: z.boolean().describe("A critical feature pinned to an external card stops when the card is unplugged, so it needs the person's acknowledgement."),
});
const Segment = z.object({ feature: z.string(), label: z.string(), bytes: z.number(), weights_bytes: z.number().nullable().describe("The model file's own size when known; the rest of `bytes` is context and buffers."), measured: z.boolean().describe("True when `bytes` is a measured running peak, false when estimated."), state: State });
const Device = z.object({ id: z.string(), name: z.string(), kind: Kind, usable_bytes: z.number(), reserve_bytes: z.number(), free_bytes: z.number(), segments: z.array(Segment) });
const Plan = z.object({
  ok: z.boolean().describe("False when a critical feature has no place even on its smallest model."),
  placements: z.array(z.object({ feature: z.string(), role: z.string(), model: z.string(), label: z.string(), device_id: z.string(), bytes: z.number(), state: State, run_on: z.string().describe("What the person asked for; auto when nothing.") })),
  unavailable: z.array(z.object({ feature: z.string(), reason: z.string() })),
  shortfalls: z.array(z.object({ feature: z.string(), needed_bytes: z.number(), best_free_bytes: z.number(), reason: z.string() })),
  devices: z.array(Device),
  totals: z.object({ usable_bytes: z.number(), used_bytes: z.number(), reserved_bytes: z.number(), free_bytes: z.number() }),
});
const View = z.object({
  run_on: z.array(RunOnView).describe("Each feature's Run on choice, what to offer, and why one could not be kept."),
  features: z.array(z.string()).describe("The features the plan was made for (the default suite when none were sent)."),
  guaranteed: Plan.describe("What keeps running with every external card unplugged."),
  full: Plan.describe("What runs with everything plugged in."),
  reasons: z.array(z.string()),
  devices_seen: z.array(z.object({ id: z.string(), name: z.string(), kind: z.string(), volatile: z.boolean() })),
});
const Body = z.object({
  features: z.array(z.string()).optional().describe("Ticked feature ids; omit for the default suite."),
  pins: z.record(z.string(), z.string()).optional().describe("Feature id to the model id the person chose by hand."),
  run_on: z.record(z.string(), RunOnChoice).optional().describe("Feature id to a Run on choice to try; omit to use the stored choices."),
  acknowledge_unplug_risk: z.array(z.string()).optional().describe("Features whose person accepted that an external pin stops on unplug; omit to use the stored acknowledgements."),
}).strict();

const preview = createRoute({
  method: "post", path: "/preview", tags: ["Hardware"], summary: "What would run where for these ticked features (fit solver, changes nothing)",
  request: { body: { required: true, content: { "application/json": { schema: Body } } } },
  responses: {
    200: { content: { "application/json": { schema: View } }, description: "The plan with every external card attached (full) and with them removed (guaranteed)." },
    400: { content: { "application/json": { schema: ErrorSchema } }, description: "A feature id or a pinned model is not known." },
  },
});
const apply = createRoute({
  method: "post", path: "/apply", tags: ["Hardware"], summary: "Record the fit solver's plan as this computer's setup",
  description: "Stores the plan and, when this computer has a hardware profile, the standard-level model pick of every ticked feature that has a model list. Refuses a plan whose guaranteed solve does not fit.",
  request: { body: { required: true, content: { "application/json": { schema: Body } } } },
  responses: {
    200: { content: { "application/json": { schema: z.object({ ok: z.literal(true), applied_at: z.string(), picks_written: z.number(), plan: View }) } }, description: "The plan is now the setup." },
    400: { content: { "application/json": { schema: ErrorSchema } }, description: "A feature id or a pinned model is not known." },
    409: { content: { "application/json": { schema: ErrorSchema } }, description: "The critical features do not fit this computer; untick one or add memory." },
  },
});

export const APPLIED_KEY = "fit.applied";
export interface AppliedFit { applied_at: string; features: string[]; pins: Record<string, string>; plan: FitView }

export function readApplied(): AppliedFit | null {
  const value = db.select().from(meta).where(eq(meta.key, APPLIED_KEY)).get()?.value;
  if (!value) return null;
  try { return JSON.parse(value) as AppliedFit; } catch { return null; }
}
export function writeApplied(applied: AppliedFit): void {
  const text = JSON.stringify(applied);
  db.insert(meta).values({ key: APPLIED_KEY, value: text }).onConflictDoUpdate({ target: meta.key, set: { value: text } }).run();
}

function badRequest(body: z.infer<typeof Body>): string | null {
  for (const id of [...(body.features ?? []), ...Object.keys(body.pins ?? {}), ...Object.keys(body.run_on ?? {}), ...(body.acknowledge_unplug_risk ?? [])]) if (!featureById(id)) return `${id} is not a feature the fit solver knows. Use one of: ${SOLVER_FEATURES.map((f) => f.id).join(", ")}.`;
  return null;
}

/** Apply makes what-if Run on choices the stored ones, so the next start and every later plan keep them. */
function persistRunOn(body: z.infer<typeof Body>): void {
  const values: Record<string, unknown> = {};
  for (const [feature, choice] of Object.entries(body.run_on ?? {})) if (!choice.startsWith("device:")) values[`stack.roles.${featureById(feature)!.role}.run_on`] = choice;
  for (const feature of body.acknowledge_unplug_risk ?? []) values[`stack.roles.${featureById(feature)!.role}.run_on_ack`] = true;
  if (Object.keys(values).length) updateSettings(values);
}

export const fitSolverRoutes = apiRouter<AppEnv>();
fitSolverRoutes.openapi(preview, async (c) => {
  const body = c.req.valid("json");
  const error = badRequest(body);
  if (error) return c.json({ error }, 400);
  return c.json(await planForThisComputer(body), 200);
});
fitSolverRoutes.openapi(apply, async (c) => {
  const body = c.req.valid("json");
  const error = badRequest(body);
  if (error) return c.json({ error }, 400);
  const plan = await planForThisComputer(body);
  if (!plan.guaranteed.ok) return c.json({ error: `${plan.guaranteed.shortfalls.map((s) => s.reason).join("; ")}. Untick a feature or add memory.` }, 409);
  const pinned = Object.entries(body.pins ?? {}).filter(([feature, model]) => !plan.full.placements.some((p) => p.feature === feature && p.model === model));
  if (pinned.length) return c.json({ error: `${pinned.map(([f, m]) => `${m} for ${f}`).join(", ")} does not fit this computer. Pick a smaller model or untick a feature.` }, 409);
  const profile = proposeProfile(await detectHardware())?.id ?? null;
  let picks = readPicks();
  let written = 0;
  if (profile) for (const placement of plan.full.placements) {
    const feature = featureById(placement.feature);
    if (!feature?.tierCategory) continue;
    picks = withPick(picks, profile, feature.tierCategory, "standard", { model: placement.model });
    written += 1;
  }
  if (written) writePicks(picks);
  const appliedAt = new Date().toISOString();
  persistRunOn(body);
  writeApplied({ applied_at: appliedAt, features: plan.features, pins: body.pins ?? {}, plan });
  fitWatcher()?.remember(plan, await probeCards());
  emitWatchEvent("fit.applied", { features: plan.features });
  reportRunOn(plan);
  return c.json({ ok: true as const, applied_at: appliedAt, picks_written: written, plan }, 200);
});
