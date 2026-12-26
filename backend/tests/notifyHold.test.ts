// NOTIFY-01 S3: quiet hours, digest, the hourly cap, retries and the failing notifier.
import { afterAll, expect, test } from "bun:test";
import * as engine from "@/notify/engine";
import * as store from "@/notify/store";
import { setup, step } from "./notifyHarness";

afterAll(() => engine.__resetNotifyForTests());

const at = (hour: number, minute = 0) => new Date(2026, 11, 1, hour, minute, 0).getTime();

test("quiet hours hold a warning but not an urgent one, then release at the end", async () => {
  const h = setup(at(23));
  h.settings["stack.notify.quiet_from"] = "22:00";
  h.settings["stack.notify.quiet_to"] = "07:00";
  engine.handleHealth({ code: "disk-full", severity: "warning", title: "Disk", open: true });
  engine.handleHealth({ code: "engine.crashed.chat", severity: "error", title: "Chat", open: true });
  await engine.settled();
  expect(h.sent.length).toBe(1);
  expect(h.sent[0]!.text).toContain("chat engine crashed");
  expect(store.listInbox().length).toBe(2);
  h.clock.t = at(7, 1) + 24 * 3_600_000;
  await step(h, 0);
  expect(h.sent.length).toBe(2);
  expect(h.sent[1]!.text).toContain("disk is nearly full");
});

test("passive entries batch into one digest at digest_time", async () => {
  const h = setup(at(8));
  engine.handleHealth({ code: "updates-available.engine.chat", severity: "info", title: "Chat update", open: true });
  engine.handleHealth({ code: "updates-available.model.x", severity: "info", title: "Model update", open: true });
  await engine.settled();
  expect(h.sent.length).toBe(0);
  await step(h, 30 * 60_000);
  expect(h.sent.length).toBe(0);
  await step(h, 31 * 60_000);
  expect(h.sent.length).toBe(1);
  expect(h.sent[0]!.kind).toBe("digest");
  await step(h, 60_000);
  expect(h.sent.length).toBe(1);
});

test("at most 20 messages per notifier per hour; extras collapse into one 'N more'", async () => {
  const h = setup();
  for (let i = 0; i < 25; i++) engine.handleHealth({ code: `engine.crashed.r${i}`, severity: "error", title: `R${i}`, open: true });
  await engine.settled();
  expect(h.sent.length).toBe(20);
  await step(h, 61 * 60_000);
  expect(h.sent.length).toBe(21);
  expect(h.sent[20]!.kind).toBe("more");
  expect(h.sent[20]!.text).toContain("5 more messages");
});

test("retries at 30 s, 2 min and 10 min, then the failing item after three failed messages", async () => {
  const h = setup();
  h.failing.on = true;
  engine.handleHealth({ code: "engine.crashed.a", severity: "error", title: "A", open: true });
  await engine.settled();
  expect(store.listLog().length).toBe(0);
  await step(h, 29_000);
  expect(store.listLog().length).toBe(0);
  await step(h, 2_000);
  await step(h, 120_000);
  await step(h, 600_000);
  expect(store.listLog().map((l) => l.result)).toEqual(["failed"]);
  expect(h.raised).toEqual([]);
  for (const code of ["engine.crashed.b", "engine.crashed.c"]) {
    engine.handleHealth({ code, severity: "error", title: code, open: true });
    await engine.settled();
    await step(h, 30_000); await step(h, 120_000); await step(h, 600_000);
  }
  expect(h.raised).toEqual(["hook"]);
  expect(store.listNotifiers().find((n) => n.name === "hook")!.state).toBe("failing");
  h.failing.on = false;
  engine.handleHealth({ code: "engine.crashed.d", severity: "error", title: "D", open: true });
  await engine.settled();
  expect(h.resolved).toEqual(["hook"]);
  expect(store.listNotifiers().find((n) => n.name === "hook")!.state).toBe("active");
});

test("a daily repeat re-sends an open notice; the log never keeps a body", async () => {
  const h = setup();
  engine.handleHealth({ code: "updates-available.engine.chat", severity: "info", title: "Chat update", open: true });
  await step(h, 24 * 3_600_000 + 1);
  await step(h, 1);
  expect(store.listInbox().length).toBe(2);
  expect(JSON.stringify(store.listLog())).not.toMatch(/"(text|body|title)"/);
});

test("disabled notifier gets no retry", async () => {
  const h = setup();
  h.failing.on = true;
  engine.handleHealth({ code: "engine.crashed.a", severity: "error", title: "A", open: true });
  await engine.settled();
  const id = store.listNotifiers().find((n) => n.name === "hook")!.id;
  store.updateNotifier(id, { enabled: false });
  h.failing.on = false;
  await step(h, 31_000);
  expect(h.sent.length).toBe(0);
  store.updateNotifier(id, { enabled: true });
  engine.handleHealth({ code: "engine.crashed.b", severity: "error", title: "B", open: true });
  await engine.settled();
  h.failing.on = true;
  engine.handleHealth({ code: "engine.crashed.c", severity: "error", title: "C", open: true });
  await engine.settled();
  store.deleteNotifier(id);
  h.failing.on = false;
  await step(h, 31_000);
  expect(h.sent.length).toBe(1);
});
