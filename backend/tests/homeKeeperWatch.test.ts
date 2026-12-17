// HOME-KEEPER-01 K6 (Home docs/plans/home-keeper-2026-12-16.md): the Stack reads the Home keeper's status file and tells its
// admin, once per state change. Fixture files, a fake sender and a fake clock.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as engine from "@/notify/engine";
import { __resetHealthForTests, list } from "@/lib/health";
import { checkHomeKeeper } from "@/lib/homeKeeperWatch";
import { setup, type Harness } from "./notifyHarness";

const dir = mkdtempSync(join(tmpdir(), "keeper-watch-"));
const file = join(dir, "status.json");
const now = Math.floor(Date.now() / 1000);
let harness: Harness;

const write = (state: string, extra: Record<string, unknown> = {}) => writeFileSync(file, JSON.stringify({
  heartbeat: now, state, since: now, downSince: now - 200, step: "restart", result: "ok", tag: "v0.1.5", schema: 187,
  databaseSchema: 187, timings: { cleanup: 0, restart: 12, reinstall: 0 }, ...extra,
}));
const check = async (at = now) => { checkHomeKeeper(file, at); await engine.settled(); };
const codes = () => list().map((item) => item.code).sort();

beforeEach(() => { __resetHealthForTests(); harness = setup(); });
afterEach(() => { rmSync(file, { force: true }); });
afterAll(() => { engine.__resetNotifyForTests(); __resetHealthForTests(); rmSync(dir, { recursive: true, force: true }); });

test("no status file is silent", async () => {
  await check();
  expect(codes()).toEqual([]);
  expect(harness.sent).toEqual([]);
});

test("down sends one alert however often it is read, then one back to normal", async () => {
  write("down");
  await check();
  write("repairing");
  await check();
  await check();
  expect(codes()).toEqual(["home-keeper.down"]);
  expect(harness.sent.map((s) => s.kind)).toEqual(["open"]);
  expect(harness.sent[0]!.text).toContain("MaiPai Home stopped answering");
  write("repaired");
  await check();
  await check();
  expect(codes()).toEqual([]);
  expect(harness.sent.map((s) => s.kind)).toEqual(["open", "resolved"]);
});

test("needs you is a second alert that says nothing was deleted", async () => {
  write("down");
  await check();
  write("needs_you", { result: "schema_ahead" });
  await check();
  await check();
  expect(codes()).toEqual(["home-keeper.down", "home-keeper.needs-you"]);
  expect(harness.sent).toHaveLength(2);
  const item = list().find((entry) => entry.code === "home-keeper.needs-you")!;
  expect(item.text).toContain("cannot read your data");
  expect(item.text).toContain("Nothing was deleted");
});

test("a heartbeat older than two minutes says the keeper is not running, and nothing else changes", async () => {
  write("down");
  await check(now + 121);
  expect(codes()).toEqual(["home-keeper.silent"]);
  expect(harness.sent).toHaveLength(1);
  write("ok", { heartbeat: now + 130 });
  await check(now + 130);
  expect(codes()).toEqual([]);
});

test("a half written file changes nothing", async () => {
  write("down");
  await check();
  writeFileSync(file, '{"state":');
  await check();
  expect(codes()).toEqual(["home-keeper.down"]);
});
