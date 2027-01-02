import { afterEach, expect, test } from "bun:test";
import { dataDir } from "@/lib/paths";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRoute, getRoute, __resetEgressForTests } from "@/egress/store";
import { addFixtureHost, resetFixtureHosts } from "@/egress/serviceWall/hosts";
import { limits } from "@/egress/serviceWall/record";
import { ServiceWall, resetServiceWallForTests } from "@/egress/serviceWall/wall";
const scratch: string[] = [];
afterEach(() => { resetFixtureHosts(); __resetEgressForTests(); resetServiceWallForTests(); for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const file = () => { const dir = mkdtempSync(join(tmpdir(), "exit-share-")); scratch.push(dir); return join(dir, "wall.json"); };

test("two exits split the cap, the refusal names its cap, and legacy files load", async () => {
  const path = file(); let now = 1_000_000; addFixtureHost("madeup.fixture.invalid");
  createRoute({ name: "one", url: "http://127.0.0.1:1111" });
  const wall = new ServiceWall({ file: path, now: () => now, spacing: false });
  const exit = "direct";
  const cap = Math.floor(limits.daily_cap_household * (limits as typeof limits & { exit_share: number }).exit_share);
  for (let i = 0; i < cap; i++) { const ticket = await wall.begin({ host: "madeup.fixture.invalid", purpose: "youtube", exit, background: false }); ticket?.release(); now += 60_000; }
  const person = await wall.begin({ host: "madeup.fixture.invalid", purpose: "youtube", exit, background: false });
  person?.release();
  const personSave = await wall.begin({ host: "madeup.fixture.invalid", purpose: "youtube.save", exit, background: true, personStarted: true });
  personSave?.release();
  await expect(wall.begin({ host: "madeup.fixture.invalid", purpose: "youtube.check", exit, background: true })).rejects.toThrow("reached the share");
  const other = await wall.begin({ host: "madeup.fixture.invalid", purpose: "youtube.check", exit: getRoute("one").id, background: true });
  expect(other).not.toBeNull();
  other?.release();
  writeFileSync(path, JSON.stringify({ stops: {}, failures: {}, counts: [] }));
  expect(new ServiceWall({ file: path, now: () => now }).health("direct")).toBe(1);
});

afterEach(() => rmSync(join(dataDir, "service-wall.json"), { force: true }));
