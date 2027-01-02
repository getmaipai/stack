import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "@/lib/paths";
import { app } from "@/app";
import { resetServiceWallForTests } from "@/egress/serviceWall/wall";
import { guardRequest } from "@/lib/requestGuard";

afterEach(() => resetServiceWallForTests());
test("YouTube exits uses the same app-level read guard as egress routes", async () => {
  expect(guardRequest(new Request("http://127.0.0.1/stack/v1/youtube/exits", { headers: { host: "127.0.0.1" } }))).toBeNull();
  const response = await app.request("/stack/v1/youtube/exits");
  expect(response.status).toBe(200);
});

afterEach(() => rmSync(join(dataDir, "service-wall.json"), { force: true }));

test("each job reports the exit it would use now", async () => {
  const body = await (await app.request("/stack/v1/youtube/exits")).json() as { jobs: Array<{ job: string; exit: string | null }> };
  expect(body.jobs.map((job) => [job.job, job.exit])).toEqual([["youtube", "direct"], ["youtube.save", "direct"], ["youtube.check", "direct"]]);
});
