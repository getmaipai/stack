// NOTIFY-01 S5: the HTTP surface. Secrets are write-only, the bell is fixed, the test route says what went wrong,
// the catalog shows on/off, and no reply or log line carries a secret.
import { beforeEach, expect, test } from "bun:test";
import { app } from "@/app";
import { db } from "@/db";
import { notifiers, notifyInbox, notifyLog, notifyOpen } from "@/db/schema";
import { __setSendersForTests } from "@/notify/runtime";
import * as store from "@/notify/store";
import { PRIVACY_ROWS } from "@/lib/privacy";

type Json = Record<string, any>;
const texts: string[] = [];
const send = async (method: string, path: string, body?: unknown): Promise<{ status: number; data: Json }> => {
  const res = await app.request(`/stack/v1/notify${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  texts.push(text);
  return { status: res.status, data: text === "" ? {} : (JSON.parse(text) as Json) };
};

beforeEach(() => {
  db.delete(notifyInbox).run(); db.delete(notifyLog).run(); db.delete(notifyOpen).run(); db.delete(notifiers).run();
  __setSendersForTests([{ kind: "webhook", send: async (_n, m) => (m.title.startsWith("Test from") ? { ok: true } : { ok: false, code: "x", why: "no" }) }, { kind: "telegram", send: async () => ({ ok: false, code: "telegram_token_rejected", why: "Telegram refused the bot token. Paste a new one from BotFather." }) }]);
});

test("the list starts with the Admin page; a secret is write-only", async () => {
  expect((await send("GET", "/notifiers")).data.notifiers.map((n: Json) => n.kind)).toEqual(["bell"]);
  const made = await send("POST", "/notifiers", { kind: "telegram", name: "phone", config: { chat_id: "42" }, secret: "BOT-SECRET-999" });
  expect(made.status).toBe(201);
  expect(made.data.secret_set).toBe(true);
  await send("GET", "/notifiers");
  expect(texts.join("\n")).not.toContain("BOT-SECRET-999");
  expect((await send("PATCH", `/notifiers/${made.data.id}`, { secret: null })).data.secret_set).toBe(false);
});

test("refusals are plain sentences and the bell cannot be changed", async () => {
  const bad = await send("POST", "/notifiers", { kind: "webhook", name: "x", config: { url: "http://169.254.169.254/x" } });
  expect(bad.status).toBe(422);
  expect(bad.data.error).toContain("link-local");
  const bell = (await send("GET", "/notifiers")).data.notifiers[0];
  expect((await send("DELETE", `/notifiers/${bell.id}`)).status).toBe(409);
  expect((await send("PATCH", `/notifiers/${bell.id}`, { enabled: false })).status).toBe(409);
  expect((await send("DELETE", "/notifiers/ntf_nothere1")).status).toBe(404);
});

test("the test route sends and says what went wrong", async () => {
  const hook = await send("POST", "/notifiers", { kind: "webhook", name: "hook", config: { url: "https://example.com/h" } });
  expect((await send("POST", `/notifiers/${hook.data.id}/test`)).data).toEqual({ ok: true, why: null });
  const tg = await send("POST", "/notifiers", { kind: "telegram", name: "tg", config: { chat_id: "1" }, secret: "t" });
  const result = await send("POST", `/notifiers/${tg.data.id}/test`);
  expect(result.data).toEqual({ ok: false, why: "Telegram refused the bot token. Paste a new one from BotFather." });
  expect((await send("GET", "/notifiers")).data.notifiers.find((n: Json) => n.name === "tg").state).toBe("failing");
});

test("catalog, inbox, summary and log", async () => {
  const catalog = (await send("GET", "/catalog")).data.events as Json[];
  expect(catalog.find((e) => e.id === "engine.down")).toMatchObject({ on: true, setting: "stack.notify.event.engine.down" });
  expect(catalog.find((e) => e.id === "network.route-down")!.setting).toBe("stack.notify.event.network.route_down");
  const item = store.addInbox({ entry_id: "engine.down", key: "k", level: "immediate", title: "t", text: "x" });
  store.addLog({ entry_id: "engine.down", key: "k", notifier: "hook", result: "sent", attempts: 1 });
  expect((await send("GET", "/inbox/summary")).data).toEqual({ unread: 1, critical_unread: 1 });
  expect((await send("GET", "/inbox?unread=true")).data.items.length).toBe(1);
  expect((await send("POST", "/inbox/read", { id: item.id })).data).toEqual({ marked: 1 });
  expect((await send("GET", "/inbox/summary")).data.unread).toBe(0);
  const log = (await send("GET", "/log?limit=5")).data.entries as Json[];
  expect(log.length).toBe(1);
  expect(Object.keys(log[0]!)).not.toContain("text");
});

test("every notifier kind that leaves the house has a privacy row", () => {
  const ids = PRIVACY_ROWS.map((row) => row.id);
  for (const kind of ["telegram", "ntfy", "webhook", "email"]) expect(ids).toContain(`notify-${kind}`);
  expect(PRIVACY_ROWS.find((row) => row.id === "notify-telegram")!.hosts).toEqual(["api.telegram.org"]);
});
