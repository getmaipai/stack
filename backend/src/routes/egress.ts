// EGRESS-01 part c (with the API half of EGRESS-03): the control surface for proxy
// routes, the rules that point work at them, the purpose registry and the resolve dry
// run. Records only; the door that sends traffic is a later slice. A login and a status
// key are write-only: no reply carries one, and no reply carries the proxy address of a
// resolve. Plan: docs/plans/egress-routes-2026-11-28.md ("API", "Refusals, in plain words").
import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { apiRouter, ErrorSchema, idParamSchema } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { EGRESS_PURPOSES, EgressError, EgressRuleSchema } from "@/egress/types";
import { resolveEgress } from "@/egress/resolve";
import { testRoute } from "@/egress/routeTest";
import { egressUsage } from "@/egress/usage";
import {
  createRoute as addRoute,
  deleteRoute,
  getRoute,
  listRoutes,
  listRules,
  loadForResolve,
  pauseRoute,
  putRule,
  deleteRule,
  resumeRoute,
  updateRoute,
  type UpdateRoutePatch,
} from "@/egress/store";

const err = (description: string) => ({ content: { "application/json": { schema: ErrorSchema } }, description });
const body = <T extends z.ZodType>(schema: T) => ({ content: { "application/json": { schema } } });
const ok = <T extends z.ZodType>(schema: T, description: string) => ({ content: { "application/json": { schema } }, description });
/** Every route here can answer with a refusal, a conflict or an internal failure. */
const refusals = { 409: err("The change was refused: the route is in use, paused or locked."), 422: err("What was sent does not work, said in plain words."), 500: err("The route could not be changed.") };

/** The public shape of one route. Never a login, never a status key, never ciphertext. */
const RouteViewSchema = z.object({
  id: z.string().openapi({ description: "`route_` plus lowercase letters and digits; rules point at this, so a rename breaks nothing." }),
  name: z.string(),
  kind: z.literal("http"),
  url: z.string().openapi({ description: "The proxy address as stored, with no login in it." }),
  has_login: z.boolean().openapi({ description: "True when a proxy login is stored. The login itself is write-only." }),
  exit_hint: z.string(),
  paused: z.boolean(),
  status_url: z.string().nullable(),
  has_status_key: z.boolean(),
  state: z.string().openapi({ description: "The honest state the route test last saw; `unknown` until a route has been tested." }),
  state_since: z.string().nullable(),
  created_at: z.string(),
  provenance: z.string(),
  hlc: z.string(),
});
const LoginSchema = z.object({ username: z.string(), password: z.string() }).strict();
const MatchSchema = z.union([
  z.object({ kind: z.literal("default") }).strict(),
  z.object({ kind: z.literal("purpose"), purpose: z.string() }).strict(),
  z.object({ kind: z.literal("host"), pattern: z.string() }).strict(),
]);
const CreateBody = z.object({
  name: z.string(),
  url: z.string(),
  exit_hint: z.string().optional(),
  login: LoginSchema.nullable().optional(),
  status_url: z.string().nullable().optional(),
  status_key: z.string().nullable().optional(),
}).strict();
const PatchBody = CreateBody.partial().extend({ paused: z.boolean().optional() }).strict();
const PutRuleBody = z.object({ match: MatchSchema, route: z.string().openapi({ description: "A route name, a route id, or `direct`." }), strict: z.boolean().optional() }).strict();
const TestBody = z.object({ test_url: z.string().optional().openapi({ description: "Where to fetch instead of the default site; a home-network address is refused." }) }).strict();
const CheckSchema = z.object({
  id: z.enum(["answers", "loads", "needs_login", "home_network"]),
  label: z.string(),
  ok: z.boolean(),
  warning: z.string().optional().openapi({ description: "Set when the check passed but found something the admin should fix." }),
  message: z.string(),
  ms: z.number().optional(),
});
const RouteTestSchema = z.object({ route: z.string(), checks: z.array(CheckSchema) });
const PurposeSchema = z.object({ id: z.string(), label: z.string(), routable: z.boolean() });
const UsageCountSchema = z.object({ requests: z.number(), bytesIn: z.number(), bytesOut: z.number(), failures: z.number(), last_used: z.string() });
const UsageSchema = z.object({ days: z.record(z.string(), z.record(z.string(), z.record(z.string(), UsageCountSchema))) });
const ResolveSchema = z.object({
  route: z.string().openapi({ description: "The route name that would carry the call, or `direct`." }),
  rule: z.enum(["call", "host", "purpose", "default"]).openapi({ description: "Which rule chose it: the call's own egress, a host rule, a purpose rule or the default." }),
  state: z.string().openapi({ description: "The route's honest state; `direct` when the call goes out directly." }),
});
const querySchema = <T extends z.ZodRawShape>(shape: T) => z.object(shape);
const inQuery = (name: string, example?: string) => z.string().openapi({ param: { name, in: "query" }, ...(example === undefined ? {} : { example }) });

const listRoutesRoute = createRoute({
  method: "get", path: "/routes", tags: ["Egress"], summary: "Every proxy route, oldest first",
  responses: { 200: ok(z.object({ routes: z.array(RouteViewSchema) }), "No login, no status key, no ciphertext."), ...refusals },
});
const createRouteRoute = createRoute({
  method: "post", path: "/routes", tags: ["Egress"], summary: "Add a proxy route (the Stack never starts or stops it)",
  request: { body: body(CreateBody) },
  responses: { 201: ok(RouteViewSchema, "The new route."), ...refusals },
});
const getRouteRoute = createRoute({
  method: "get", path: "/routes/{id}", tags: ["Egress"], summary: "One route, by id or by name", request: { params: idParamSchema("id") },
  responses: { 200: ok(RouteViewSchema, "The route as stored."), ...refusals },
});
const patchRouteRoute = createRoute({
  method: "patch", path: "/routes/{id}", tags: ["Egress"], summary: "Change a route; a login of null clears it", request: { params: idParamSchema("id"), body: body(PatchBody) },
  responses: { 200: ok(RouteViewSchema, "The route after the change."), ...refusals },
});
const deleteRouteRoute = createRoute({
  method: "delete", path: "/routes/{id}", tags: ["Egress"], summary: "Remove a route; a rule that names it blocks the removal", request: { params: idParamSchema("id") },
  responses: { 200: ok(z.object({ ok: z.literal(true) }), "Route removed."), ...refusals },
});
const pauseRouteRoute = createRoute({
  method: "post", path: "/routes/{id}/pause", tags: ["Egress"], summary: "Pause a route (a paused route refuses every request)", request: { params: idParamSchema("id") },
  responses: { 200: ok(RouteViewSchema, "The paused route."), ...refusals },
});
const resumeRouteRoute = createRoute({
  method: "post", path: "/routes/{id}/resume", tags: ["Egress"], summary: "Resume a paused route", request: { params: idParamSchema("id") },
  responses: { 200: ok(RouteViewSchema, "The resumed route."), ...refusals },
});
const testRouteRoute = createRoute({
  method: "post", path: "/routes/{id}/test", tags: ["Egress"],
  summary: "Run the four route checks and record the state they saw",
  request: { params: idParamSchema("id"), body: body(TestBody.optional()) },
  responses: { 200: ok(RouteTestSchema, "Four checks in plain words; a warning means the check passed but found something to fix."), 503: err("The proxy did not answer."), ...refusals },
});
const listRulesRoute = createRoute({
  method: "get", path: "/rules", tags: ["Egress"], summary: "Every rule, default first, then hosts, then purposes",
  responses: { 200: ok(z.object({ rules: z.array(EgressRuleSchema) }), "A rule's route is a route id or `direct`."), ...refusals },
});
const putRuleRoute = createRoute({
  method: "put", path: "/rules", tags: ["Egress"], summary: "Store one rule; a second write for the same match replaces the first",
  request: { body: body(PutRuleBody) },
  responses: { 200: ok(z.object({ rule: EgressRuleSchema }), "The rule as stored, with the route kept as an id."), ...refusals },
});
const deleteRulesRoute = createRoute({
  method: "delete", path: "/rules", tags: ["Egress"],
  summary: "Remove one rule by its match, given as a query (`default`, `purpose:<id>` or `host:<pattern>`); the default rule cannot be removed",
  request: { query: querySchema({ match: inQuery("match", "purpose:search").optional() }) },
  responses: { 200: ok(z.object({ rules: z.array(EgressRuleSchema) }), "The rules that are left."), 400: err("No match was given."), ...refusals },
});
const purposesRoute = createRoute({
  method: "get", path: "/purposes", tags: ["Egress"], summary: "The purpose registry, for a rule picker",
  responses: { 200: ok(z.object({ purposes: z.array(PurposeSchema) }), "Every purpose a rule may name."), ...refusals },
});
const usageRoute = createRoute({
  method: "get", path: "/usage", tags: ["Egress"],
  summary: "Daily egress counts by route and purpose; resets when the Stack restarts",
  responses: { 200: ok(UsageSchema, "The last 14 local calendar days of counts. No destination names are recorded.") },
});
const resolveRoute = createRoute({
  method: "get", path: "/resolve", tags: ["Egress"],
  summary: "Dry run: which route would carry this call, with no address and no login",
  request: { query: querySchema({ purpose: inQuery("purpose", "search"), egress: inQuery("egress", "vpn-1").optional(), host: inQuery("host", "example.com").optional() }) },
  responses: { 200: ok(ResolveSchema, "The route name, the rule that chose it and the route's state."), ...refusals },
});

/** Why the call failed, in plain words: the refusal's own status, or a 500 with what to do next. */
function refusalFor(c: Context<AppEnv>, error: unknown, status?: number) {
  if (error instanceof EgressError) return c.json({ error: error.message }, (status ?? error.status) as 409 | 422 | 500);
  return c.json({ error: "The route could not be changed. Try again." }, 500);
}

export const egressRoutes = apiRouter<AppEnv>();

egressRoutes.openapi(listRoutesRoute, (c) => {
  try { return c.json({ routes: listRoutes() }, 200); } catch (error) { return refusalFor(c, error); }
});
egressRoutes.openapi(createRouteRoute, (c) => {
  try { return c.json(addRoute(c.req.valid("json")), 201); } catch (error) { return refusalFor(c, error); }
});
egressRoutes.openapi(listRulesRoute, (c) => {
  try { return c.json({ rules: listRules() }, 200); } catch (error) { return refusalFor(c, error); }
});
egressRoutes.openapi(putRuleRoute, (c) => {
  const rule = c.req.valid("json");
  try { return c.json({ rule: putRule({ match: rule.match, route: rule.route, strict: rule.strict ?? false }) }, 200); } catch (error) { return refusalFor(c, error); }
});
egressRoutes.openapi(deleteRulesRoute, (c) => {
  const match = c.req.valid("query").match;
  if (match === undefined) return c.json({ error: "Say which rule to remove: match=default, match=purpose:<id> or match=host:<pattern>." }, 400);
  try {
    deleteRule(match);
    return c.json({ rules: listRules() }, 200);
  } catch (error) {
    // The default rule exists and cannot go, so that is a conflict, not a bad request.
    if (error instanceof EgressError && match === "default") return refusalFor(c, error, 409);
    return refusalFor(c, error);
  }
});
egressRoutes.openapi(purposesRoute, (c) => c.json({ purposes: EGRESS_PURPOSES.map((purpose) => ({ id: purpose.id, label: purpose.label, routable: purpose.routable })) }, 200));
egressRoutes.openapi(usageRoute, (c) => c.json(egressUsage(), 200));
egressRoutes.openapi(resolveRoute, (c) => {
  const query = c.req.valid("query");
  try {
    const loaded = loadForResolve();
    const resolved = resolveEgress({
      purpose: query.purpose,
      ...(query.egress === undefined ? {} : { call: query.egress }),
      ...(query.host === undefined ? {} : { host: query.host }),
      routes: loaded.routes,
      rules: loaded.rules,
    });
    const chosen = resolved.route;
    if (chosen === "direct") return c.json({ route: "direct" as const, rule: resolved.rule, state: "direct" as const }, 200);
    // The honest state lives on the stored view; the record resolve was handed carries only the public fields.
    return c.json({ route: chosen.name, rule: resolved.rule, state: getRoute(chosen.id).state }, 200);
  } catch (error) { return refusalFor(c, error); }
});
// The routes above answer a fixed word (`routes`, `rules`, `purposes`, `resolve`); these
// name one route by id or by name, so they are registered last.
egressRoutes.openapi(getRouteRoute, (c) => {
  try { return c.json(getRoute(c.req.valid("param").id), 200); } catch (error) { return refusalFor(c, error); }
});
egressRoutes.openapi(patchRouteRoute, (c) => {
  const { id } = c.req.valid("param");
  const patch = c.req.valid("json") as UpdateRoutePatch;
  try { return c.json(updateRoute(id, patch), 200); } catch (error) { return refusalFor(c, error); }
});
egressRoutes.openapi(deleteRouteRoute, (c) => {
  try { deleteRoute(c.req.valid("param").id); return c.json({ ok: true as const }, 200); } catch (error) { return refusalFor(c, error); }
});
egressRoutes.openapi(pauseRouteRoute, (c) => {
  try { return c.json(pauseRoute(c.req.valid("param").id), 200); } catch (error) { return refusalFor(c, error); }
});
egressRoutes.openapi(resumeRouteRoute, (c) => {
  try { return c.json(resumeRoute(c.req.valid("param").id), 200); } catch (error) { return refusalFor(c, error); }
});
egressRoutes.openapi(testRouteRoute, async (c) => {
  const { id } = c.req.valid("param");
  const sent = c.req.valid("json") as { test_url?: string } | undefined;
  // A test URL on a home-network address is refused here: only the door's own tests may pass allowPrivate.
  try {
    const result = await testRoute(id, sent?.test_url === undefined ? {} : { testUrl: sent.test_url });
    return c.json(result, 200);
  } catch (error) { return refusalFor(c, error); }
});
