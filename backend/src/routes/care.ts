// HW-CARE-01: temperatures, fans and bounded controls for this computer. Who may call is decided before these run (lib/adminGuard.ts).
import { createRoute, z } from "@hono/zod-openapi";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { AlertSchema, ControlSchema, DeviceSchema, MachineSchema, SensorSchema } from "@/care/types";
import { CareError, overview, revertControl, sample, sensorHistory, setControl } from "@/care/registry";

const Overview = z.object({
  machine: MachineSchema, sampled_at: z.string().nullable(), now: z.string(),
  management: z.object({ allowed: z.boolean(), setting: z.string(), lease_minutes: z.number(), helper_installed: z.boolean() }),
  devices: z.array(DeviceSchema), sensors: z.array(SensorSchema), controls: z.array(ControlSchema), alerts: z.array(AlertSchema), unavailable: z.array(z.object({ provider: z.string(), reason: z.string() })),
});
const Fail = z.object({ error: z.string(), code: z.string() });
const failure = (description: string) => ({ content: { "application/json": { schema: Fail } }, description });
const ok = (description: string) => ({ content: { "application/json": { schema: Overview } }, description });
const Id = z.object({ id: z.string() });

const getRoute = createRoute({ method: "get", path: "/", tags: ["Hardware care"], summary: "This computer: devices, sensors, controls and alerts", description: "Readings are at most 10 seconds old. Reading never changes anything.", responses: { 200: ok("The latest readings.") } });
const historyRoute = createRoute({
  method: "get", path: "/history", tags: ["Hardware care"], summary: "One sensor's readings over the last hour",
  request: { query: z.object({ sensor: z.string(), minutes: z.coerce.number().int().min(1).max(60).optional() }) },
  responses: { 200: { content: { "application/json": { schema: z.object({ sensor: z.string(), points: z.array(z.object({ t: z.string(), v: z.number() })) }) } }, description: "Oldest first." }, 404: failure("No such sensor on this computer.") },
});
const alertsRoute = createRoute({ method: "get", path: "/alerts", tags: ["Hardware care"], summary: "Sensors at or past a warning or critical limit", responses: { 200: { content: { "application/json": { schema: z.object({ alerts: z.array(AlertSchema) }) } }, description: "Empty when everything is within limits." } } });
const putRoute = createRoute({
  method: "put", path: "/controls/{id}", tags: ["Hardware care"], summary: "Hold a control at a value until the lease ends",
  description: "Needs the setting `stack.care.management`. The value must be inside the control's bounds. The hold ends by itself after `management.lease_minutes`, when the Stack stops or starts, or when any sensor reaches its critical limit; `DELETE` ends it at once.",
  request: { params: Id, body: { content: { "application/json": { schema: z.object({ value: z.union([z.string(), z.number()]) }) } } } },
  responses: { 200: ok("The readings after the change."), 400: failure("The value is outside the control's bounds."), 403: failure("Hardware changes are off in Settings."), 404: failure("No such control."), 409: failure("The control cannot be changed, or the change failed.") },
});
const deleteRoute = createRoute({
  method: "delete", path: "/controls/{id}", tags: ["Hardware care"], summary: "Give a control back to automatic",
  request: { params: Id }, responses: { 200: ok("The readings after the change."), 404: failure("No such control."), 409: failure("The control could not be given back.") },
});

const statusOf = (e: CareError): 400 | 403 | 404 | 409 => (e.code === "out_of_bounds" ? 400 : e.code === "not_allowed" ? 403 : e.code === "unknown_control" ? 404 : 409);

export const careRoutes = apiRouter<AppEnv>();
careRoutes.openapi(getRoute, async (c) => {
  if (!overview().sampled_at) await sample();
  return c.json(overview(), 200);
});
careRoutes.openapi(historyRoute, (c) => {
  const q = c.req.valid("query");
  const points = sensorHistory(q.sensor, q.minutes ?? 60);
  return points ? c.json({ sensor: q.sensor, points }, 200) : c.json({ error: "This computer has no sensor with that id.", code: "unknown_sensor" }, 404);
});
careRoutes.openapi(alertsRoute, (c) => c.json({ alerts: overview().alerts }, 200));
careRoutes.openapi(putRoute, async (c) => {
  try { return c.json(await setControl(c.req.valid("param").id, c.req.valid("json").value), 200); }
  catch (error) { if (error instanceof CareError) return c.json({ error: error.message, code: error.code }, statusOf(error)); throw error; }
});
careRoutes.openapi(deleteRoute, async (c) => {
  try { return c.json(await revertControl(c.req.valid("param").id), 200); }
  catch (error) { if (error instanceof CareError) return c.json({ error: error.message, code: error.code }, statusOf(error) === 400 ? 409 : statusOf(error) as 404 | 409); throw error; }
});
