import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "@/lib/paths";
import { db } from "@/db";
import { egressRoutes, egressRules } from "@/db/schema";
import { createRoute, putRule, __resetEgressForTests } from "@/egress/store";
import { createStackYouTubeReader } from "@/youtube/stackReader";
import { resetServiceWallForTests } from "@/egress/serviceWall/wall";
afterEach(() => { db.delete(egressRules).run(); db.delete(egressRoutes).run(); __resetEgressForTests(); resetServiceWallForTests(); });
test("one reader session keeps its route after a rule change and a block", async () => {
  createRoute({ name: "session-route", url: "http://127.0.0.1:1111" });
  const calls: string[] = [];
  const reader = createStackYouTubeReader({ egress: "session-route", background: false, send: (async (_purpose: string, _url: string, options: { egress?: string }) => { calls.push(options.egress ?? ""); return new Response(JSON.stringify({ playabilityStatus: { status: "OK" }, videoDetails: { videoId: "fixture0001", title: "Fixture", author: "Test" } }), { status: 200 }); }) as any });
  putRule({ match: { kind: "purpose", purpose: "youtube" }, route: "direct", strict: false });
  await reader.video("fixture0001");
  expect(calls).toEqual(["session-route"]);
});

afterEach(() => rmSync(join(dataDir, "service-wall.json"), { force: true }));
