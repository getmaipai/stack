// NOTIFY-01 step 5: the control surface of the operator notification system. Admin only: the Stack tells its own admin
// and knows no other recipient. Secrets are write-only (a reply carries `secret_set`, never the value). The sent log has
// no message body. Plan: docs/plans/stack-notifications-2026-12-01.md ("Delivery", "Settings and the screen").
import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { apiRouter, ErrorSchema, idParamSchema } from "@maipai/core/src/openapi";
import { StackNotifier } from "@maipai/spec/stack/ts/stack-notifier.js";
import { StackNotificationCatalogEntry } from "@maipai/spec/stack/ts/stack-notification-catalog-entry.js";
import { StackNotificationInboxItem } from "@maipai/spec/stack/ts/stack-notification-inbox-item.js";
import { StackNotificationLogEntry } from "@maipai/spec/stack/ts/stack-notification-log-entry.js";
import type { AppEnv } from "@/types";
import { NOTIFICATION_CATALOG, eventSettingKey } from "@/notify/catalog";
import { testNotifier } from "@/notify/senders";
import { sharedSenders } from "@/notify/runtime";
import { settingValues } from "@/settings";
import * as store from "@/notify/store";

const err = (description: string) => ({ content: { "application/json": { schema: ErrorSchema } }, description });
const ok = <T extends z.ZodType>(schema: T, description: string) => ({ content: { "application/json": { schema } }, description });
const body = <T extends z.ZodType>(schema: T) => ({ content: { "application/json": { schema } } });
const refusals = { 404: err("There is no such notifier."), 409: err("The Admin page notifier is built in and cannot change."), 422: err("What was sent does not work, said in plain words."), 500: err("The change could not be made.") };

const CreateBody = z.object({
  kind: z.enum(["telegram", "ntfy", "webhook", "email"]),
  name: z.string(),
  config: z.record(z.string(), z.unknown()),
  secret: z.string().nullable().optional().openapi({ description: "Write-only: the bot token, access token, signing secret or mail password." }),
  route: z.string().nullable().optional(),
  events: z.array(z.string()).nullable().optional(),
  short_messages: z.boolean().optional(),
}).strict();
const PatchBody = z.object({
  name: z.string().optional(), enabled: z.boolean().optional(), config: z.record(z.string(), z.unknown()).optional(),
  secret: z.string().nullable().optional(), route: z.string().nullable().optional(), events: z.array(z.string()).nullable().optional(), short_messages: z.boolean().optional(),
}).strict();
const TestResult = z.object({ ok: z.boolean(), why: z.string().nullable() });
const ReadBody = z.object({ id: z.string().openapi({ description: "An inbox item id, or `all`." }) }).strict();
const query = <T extends z.ZodRawShape>(shape: T) => z.object(shape);
const inQuery = (name: string, example?: string) => z.string().openapi({ param: { name, in: "query" }, ...(example === undefined ? {} : { example }) });
const CatalogItem = StackNotificationCatalogEntry.and(z.object({ on: z.boolean(), setting: z.string() }));

const tags = ["Notifications"];
const listNotifiersRoute = createRoute({ method: "get", path: "/notifiers", tags, summary: "Every notifier, the Admin page first", responses: { 200: ok(z.object({ notifiers: z.array(StackNotifier) }), "No secret value, only `secret_set`."), ...refusals } });
const createNotifierRoute = createRoute({ method: "post", path: "/notifiers", tags, summary: "Add a notifier (Telegram, ntfy, webhook or email)", request: { body: body(CreateBody) }, responses: { 201: ok(StackNotifier, "The new notifier, not yet tested."), ...refusals } });
const patchNotifierRoute = createRoute({ method: "patch", path: "/notifiers/{id}", tags, summary: "Change, pause or resume a notifier; a secret of null clears it", request: { params: idParamSchema("id"), body: body(PatchBody) }, responses: { 200: ok(StackNotifier, "The notifier after the change."), ...refusals } });
const deleteNotifierRoute = createRoute({ method: "delete", path: "/notifiers/{id}", tags, summary: "Remove a notifier", request: { params: idParamSchema("id") }, responses: { 200: ok(z.object({ ok: z.literal(true) }), "Removed."), ...refusals } });
const testNotifierRoute = createRoute({ method: "post", path: "/notifiers/{id}/test", tags, summary: "Send \"Test from <Stack name>\" and say what went wrong, if anything", request: { params: idParamSchema("id") }, responses: { 200: ok(TestResult, "`why` names what went wrong and the fix."), ...refusals } });
const catalogRoute = createRoute({ method: "get", path: "/catalog", tags, summary: "Every event the Stack can tell its admin about, with whether it is on", responses: { 200: ok(z.object({ events: z.array(CatalogItem) }), "Switch one with the setting named in `setting`."), ...refusals } });
const inboxRoute = createRoute({ method: "get", path: "/inbox", tags, summary: "The admin page inbox, newest first", request: { query: query({ unread: inQuery("unread", "true").optional() }) }, responses: { 200: ok(z.object({ items: z.array(StackNotificationInboxItem) }), "Items stay 30 days."), ...refusals } });
const inboxSummaryRoute = createRoute({ method: "get", path: "/inbox/summary", tags, summary: "The count behind the bell badge", responses: { 200: ok(z.object({ unread: z.number(), critical_unread: z.number() }), "Unread items, and how many are urgent."), ...refusals } });
const inboxReadRoute = createRoute({ method: "post", path: "/inbox/read", tags, summary: "Mark one inbox item, or all, as read", request: { body: body(ReadBody) }, responses: { 200: ok(z.object({ marked: z.number() }), "How many items changed."), ...refusals } });
const logRoute = createRoute({ method: "get", path: "/log", tags, summary: "The sent log: one row per message and notifier, never the message", request: { query: query({ limit: inQuery("limit", "50").optional(), since: inQuery("since").optional() }) }, responses: { 200: ok(z.object({ entries: z.array(StackNotificationLogEntry) }), "Newest first, 30 days."), ...refusals } });

type Status = 404 | 409 | 422 | 500;
function refusalFor(c: Context<AppEnv>, error: unknown) {
  if (error instanceof store.NotifyError) {
    const status: Status = error.code === "unknown_notifier" ? 404 : error.code === "bell_fixed" ? 409 : 422;
    return c.json({ error: error.message }, status);
  }
  return c.json({ error: "The change could not be made. Try again." }, 500);
}

export const notifyRoutes = apiRouter<AppEnv>();

notifyRoutes.openapi(listNotifiersRoute, (c) => {
  try { return c.json({ notifiers: store.listNotifiers() }, 200); } catch (error) { return refusalFor(c, error); }
});
notifyRoutes.openapi(createNotifierRoute, (c) => {
  try { return c.json(store.createNotifier(c.req.valid("json")), 201); } catch (error) { return refusalFor(c, error); }
});
notifyRoutes.openapi(patchNotifierRoute, (c) => {
  try { return c.json(store.updateNotifier(c.req.valid("param").id, c.req.valid("json")), 200); } catch (error) { return refusalFor(c, error); }
});
notifyRoutes.openapi(deleteNotifierRoute, (c) => {
  try { store.deleteNotifier(c.req.valid("param").id); return c.json({ ok: true as const }, 200); } catch (error) { return refusalFor(c, error); }
});
notifyRoutes.openapi(testNotifierRoute, async (c) => {
  try {
    const notifier = store.getNotifier(c.req.valid("param").id);
    const result = await testNotifier(notifier, sharedSenders());
    if (notifier.kind !== "bell") store.recordNotifierResult(notifier.id, result.ok, result.ok ? null : result.why);
    return c.json({ ok: result.ok, why: result.ok ? null : result.why }, 200);
  } catch (error) { return refusalFor(c, error); }
});
notifyRoutes.openapi(catalogRoute, (c) => {
  const values = settingValues();
  return c.json({ events: NOTIFICATION_CATALOG.map((entry) => ({ ...entry, on: typeof values[eventSettingKey(entry.id)] === "boolean" ? values[eventSettingKey(entry.id)] === true : entry.default_on, setting: eventSettingKey(entry.id) })) }, 200);
});
notifyRoutes.openapi(inboxRoute, (c) => c.json({ items: store.listInbox({ unread: c.req.valid("query").unread === "true" }) }, 200));
notifyRoutes.openapi(inboxSummaryRoute, (c) => c.json(store.summary(), 200));
notifyRoutes.openapi(inboxReadRoute, (c) => c.json({ marked: store.markRead(c.req.valid("json").id) }, 200));
notifyRoutes.openapi(logRoute, (c) => {
  const q = c.req.valid("query");
  const limit = q.limit === undefined ? 100 : Math.min(500, Math.max(1, Number(q.limit) || 100));
  return c.json({ entries: store.listLog({ limit, ...(q.since === undefined ? {} : { since: q.since }) }) }, 200);
});
