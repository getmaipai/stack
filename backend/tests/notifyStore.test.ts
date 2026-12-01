// NOTIFY-01 S2: the store. Secrets are ciphertext and never returned, the bell is fixed,
// config refusals are plain sentences, prune keeps 30 days, log rows carry no body.
import { beforeEach, expect, test } from "bun:test";
import { db } from "@/db";
import { notifiers, notifyInbox, notifyLog, notifyOpen } from "@/db/schema";
import * as store from "@/notify/store";

beforeEach(() => {
  db.delete(notifyInbox).run(); db.delete(notifyLog).run(); db.delete(notifyOpen).run(); db.delete(notifiers).run();
});

test("the bell exists after the first read and is fixed", () => {
  const bell = store.listNotifiers().find((n) => n.kind === "bell")!;
  expect(bell.name).toBe("Admin page");
  expect(() => store.deleteNotifier(bell.id)).toThrow(/cannot be deleted/);
  expect(() => store.updateNotifier(bell.id, { enabled: false })).toThrow(/always on/);
  expect(() => store.updateNotifier(bell.id, { name: "x" })).toThrow(/renamed/);
  expect(store.listNotifiers().filter((n) => n.kind === "bell").length).toBe(1);
});

test("a secret is stored as ciphertext and never returned", () => {
  const made = store.createNotifier({ kind: "telegram", name: "phone", config: { chat_id: "42" }, secret: "SECRET-TOKEN-123" });
  expect(made.secret_set).toBe(true);
  const raw = db.select().from(notifiers).all().find((r) => r.id === made.id)!;
  expect(raw.secretCipher).not.toBeNull();
  expect(raw.secretCipher).not.toContain("SECRET-TOKEN-123");
  expect(JSON.stringify(store.listNotifiers())).not.toContain("SECRET-TOKEN-123");
  expect(store.getNotifierSecret(made.id)).toBe("SECRET-TOKEN-123");
  expect(store.updateNotifier(made.id, { secret: null }).secret_set).toBe(false);
  expect(store.getNotifierSecret(made.id)).toBeNull();
});

test("config refusals are plain sentences", () => {
  let n = 0;
  const bad = (kind: "telegram" | "ntfy" | "webhook" | "email", config: unknown, re: RegExp) =>
    expect(() => store.createNotifier({ kind, name: `n${n++}`, config })).toThrow(re);
  bad("telegram", {}, /needs a chat id/);
  bad("ntfy", { server: "ftp://x", topic: "t" }, /web address/);
  bad("ntfy", { server: "https://ntfy.example.com" }, /needs a topic/);
  bad("webhook", { url: "http://169.254.169.254/x" }, /link-local/);
  bad("webhook", { url: "http://[fe80::1]/x" }, /link-local/);
  bad("email", { host: "m.example.com" }, /needs a port/);
  expect(() => store.createNotifier({ kind: "bell", name: "b", config: {} })).toThrow(/built in/);
  store.createNotifier({ kind: "webhook", name: "hook", config: { url: "https://example.com/h" } });
  expect(() => store.createNotifier({ kind: "webhook", name: "hook", config: { url: "https://example.com/h" } })).toThrow(/already exists/);
});

test("inbox, read state, resolve and summary", () => {
  const a = store.addInbox({ entry_id: "engine.down", key: "engine.crashed.chat", level: "immediate", title: "Chat down", text: "The chat engine crashed." });
  store.addInbox({ entry_id: "disk.full", key: "disk-full", level: "time_sensitive", title: "Disk", text: "Full." });
  expect(store.summary()).toEqual({ unread: 2, critical_unread: 1 });
  store.markRead(a.id);
  expect(store.listInbox({ unread: true }).length).toBe(1);
  expect(store.resolveInbox("disk-full")).toBe(1);
  expect(store.markRead("all")).toBe(1);
  expect(store.summary().unread).toBe(0);
});

test("prune keeps 30 days; log rows have no body field", () => {
  store.addInbox({ entry_id: "disk.full", key: "k", level: "time_sensitive", title: "t", text: "x" });
  const entry = store.addLog({ entry_id: "disk.full", key: "k", notifier: "phone", result: "sent", attempts: 1 });
  expect(Object.keys(entry).sort()).toEqual(["at", "attempts", "entry_id", "error_code", "id", "key", "notifier", "result"]);
  expect(store.pruneOlderThan(30)).toBe(0);
  const later = new Date(Date.now() + 31 * 86_400_000);
  expect(store.pruneOlderThan(30, later)).toBe(2);
  expect(store.listInbox().length + store.listLog().length).toBe(0);
});

test("dedupe state opens, counts, flaps and closes", () => {
  expect(store.getOpen("k")).toBeNull();
  store.openNotice("k", "disk.full");
  expect(store.openNotice("k", "disk.full").count).toBe(2);
  store.markSent("k", "2026-12-01T00:00:00.000Z");
  store.setFlaps("k", ["a"]);
  expect(store.getOpen("k")).toMatchObject({ lastSentAt: "2026-12-01T00:00:00.000Z", flaps: ["a"] });
  store.closeNotice("k");
  expect(store.getOpen("k")).toBeNull();
});
