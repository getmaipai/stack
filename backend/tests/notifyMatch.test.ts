// NOTIFY-01 S3: matching, dedupe, flap guard, close and the catch-all.
import { afterAll, expect, test } from "bun:test";
import * as engine from "@/notify/engine";
import * as store from "@/notify/store";
import { setup } from "./notifyHarness";

afterAll(() => engine.__resetNotifyForTests());

const down = (code: string, open = true) => engine.handleHealth({ code, severity: "error", title: "Chat is down", open });

test("one open notice per key: a repeat sends nothing", async () => {
  const h = setup();
  down("engine.crashed.chat");
  down("engine.crashed.chat");
  await engine.settled();
  expect(h.sent.length).toBe(1);
  expect(h.sent[0]!.text).toContain("[Test Stack]");
  expect(h.sent[0]!.text).toContain("The chat engine crashed");
  expect(store.listInbox().length).toBe(1);
});

test("resolve sends one back-to-normal and marks the inbox row resolved", async () => {
  const h = setup();
  down("engine.crashed.chat");
  await engine.settled();
  down("engine.crashed.chat", false);
  down("engine.crashed.chat", false);
  await engine.settled();
  expect(h.sent.map((s) => s.kind)).toEqual(["open", "resolved"]);
  expect(store.listInbox()[0]!.resolved).toBe(true);
});

test("flap guard: three opens an hour, the fourth says it keeps happening once", async () => {
  const h = setup();
  for (let i = 0; i < 6; i++) { down("engine.crashed.chat"); down("engine.crashed.chat", false); h.clock.t += 60_000; }
  await engine.settled();
  expect(h.sent.filter((s) => s.kind === "open").length).toBe(3);
  expect(h.sent.filter((s) => s.kind === "flap").length).toBe(1);
  h.clock.t += 3_700_000;
  down("engine.crashed.chat");
  await engine.settled();
  expect(h.sent.filter((s) => s.kind === "open").length).toBe(4);
});

test("an unknown error code uses the catch-all; an unknown warning sends nothing", async () => {
  const h = setup();
  engine.handleHealth({ code: "mystery.thing", severity: "warning", title: "x", open: true });
  engine.handleHealth({ code: "mystery.bad", severity: "error", title: "Something broke", open: true });
  await engine.settled();
  expect(h.sent.length).toBe(1);
  expect(h.sent[0]!.text).toContain("no message for yet");
});

test("an event switched off sends nothing, and the bell stays quiet too", async () => {
  const h = setup();
  h.settings["stack.notify.event.engine.down"] = false;
  down("engine.crashed.chat");
  await engine.settled();
  expect(h.sent.length).toBe(0);
  expect(store.listInbox().length).toBe(0);
});

test("feed events: needs_person opens and closes; a healed record opens and closes at once", async () => {
  const h = setup();
  engine.handleEvent("browser.needs_person", { host: "example.com", needed: true });
  engine.handleEvent("browser.needs_person", { host: "example.com", needed: false });
  engine.handleHeal({ id: "x", kind: "healed", at: "", role: "chat", cause: "", causeKind: "" });
  await engine.settled();
  expect(h.sent.map((s) => s.kind)).toEqual(["open", "resolved"]); // engine.healed is passive: it waits for the digest
  expect(h.sent[0]!.text).toContain("example.com");
  expect(store.getOpen("engine.healed:chat")).toBeNull();
});

test("a notifier that carries only some events skips the others", async () => {
  const h = setup(undefined, false);
  store.createNotifier({ kind: "webhook", name: "only-disk", config: { url: "https://example.com/d" }, events: ["disk.full"] });
  down("engine.crashed.chat");
  engine.handleHealth({ code: "disk-full", severity: "warning", title: "Disk", open: true });
  await engine.settled();
  expect(h.sent.length).toBe(1);
  expect(h.sent[0]!.text).toContain("disk is nearly full");
});
