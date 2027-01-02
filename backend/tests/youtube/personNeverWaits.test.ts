import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addFixtureHost, resetFixtureHosts } from "@/egress/serviceWall/hosts";
import { ServiceWall } from "@/egress/serviceWall/wall";
const dirs: string[] = [];
afterEach(() => { resetFixtureHosts(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
test("a person API call never sleeps while background pacing stays separate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "person-wall-")); dirs.push(dir); let now = 1000; let sleeps = 0; let wake!: () => void; let block = false;
  const wall = new ServiceWall({ file: join(dir, "wall.json"), now: () => now, spacing: true, sleep: async (ms) => { sleeps++; if (block) await new Promise<void>((resolve) => { wake = resolve; }); now += ms; } });
  addFixtureHost("madeup.fixture.invalid");
  const seed = await wall.begin({ host: "madeup.fixture.invalid", purpose: "youtube.check", exit: "direct", background: true }); seed?.release(); block = true; sleeps = 0;
  let backgroundDone = false;
  const bg = wall.begin({ host: "madeup.fixture.invalid", purpose: "youtube.check", exit: "direct", background: true }).then((ticket) => { backgroundDone = true; return ticket; });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(sleeps).toBe(1);
  const personSleepCount = sleeps;
  const person = await wall.begin({ host: "madeup.fixture.invalid", purpose: "youtube", exit: "direct", background: false });
  person?.release();
  expect(sleeps).toBe(personSleepCount);
  expect(backgroundDone).toBe(false);
  wake();
  const ticket = await bg; ticket?.release();
});

test("person-started saves do not hold the background slot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "person-slot-")); dirs.push(dir); let releaseSave!: () => void;
  const wall = new ServiceWall({ file: join(dir, "wall.json"), spacing: false });
  addFixtureHost("madeup.fixture.invalid");
  const save = await wall.begin({ host: "madeup.fixture.invalid", purpose: "youtube.save", exit: "direct", background: true, personStarted: true });
  const checkPromise = wall.begin({ host: "madeup.fixture.invalid", purpose: "youtube.check", exit: "direct", background: true });
  const check = await Promise.race([checkPromise, new Promise<null>((resolve) => setTimeout(() => resolve(null), 25))]);
  expect(check).not.toBeNull();
  save?.release(); check?.release();
  void releaseSave;
});
