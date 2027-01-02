import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { addFixtureHost, resetFixtureHosts } from "@/egress/serviceWall/hosts";
import { ServiceWall } from "@/egress/serviceWall/wall";
describe("service wall API spacing", () => {
 test("person APIs never wait; background APIs are paced and byte requests are not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wall-interval-")); let now = 1000; const waits: number[] = [];
  const wall = new ServiceWall({ spacing: true, file: join(dir, "wall.json"), now: () => now, sleep: async (ms) => { waits.push(ms); now += ms; } });
  addFixtureHost("youtube.fixture.invalid", "youtube", "api"); addFixtureHost("image.fixture.invalid", "youtube", "image");
  try {
   const first = await wall.begin({ host: "youtube.fixture.invalid", purpose: "youtube", exit: "direct", background: false }); first?.release();
   const second = await wall.begin({ host: "youtube.fixture.invalid", purpose: "youtube", exit: "direct", background: false }); second?.release();
   expect(waits).toEqual([]);
   const third = await wall.begin({ host: "youtube.fixture.invalid", purpose: "youtube.check", exit: "direct", background: true }); third?.release();
   const fourth = await wall.begin({ host: "youtube.fixture.invalid", purpose: "youtube.check", exit: "direct", background: true }); fourth?.release();
   const image = await wall.begin({ host: "image.fixture.invalid", purpose: "youtube", exit: "direct", background: false }); image?.release();
   expect(waits).toEqual([2000, 2000]);
  } finally { resetFixtureHosts(); rmSync(dir, { recursive: true, force: true }); }
 });
});
