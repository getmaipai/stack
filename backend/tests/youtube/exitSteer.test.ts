import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "@/lib/paths";
import { db } from "@/db";
import { egressRoutes, egressRules } from "@/db/schema";
import { createRoute, getRoute, __resetEgressForTests } from "@/egress/store";
import { chooseYouTubeExit } from "@/egress/serviceWall/exits";
import { resetServiceWallForTests, serviceWall } from "@/egress/serviceWall/wall";
afterEach(() => { db.delete(egressRules).run(); db.delete(egressRoutes).run(); __resetEgressForTests(); resetServiceWallForTests(); });
test("health steers only among unruled VPN exits", () => {
  createRoute({ name: "weak", url: "http://127.0.0.1:1111" }); createRoute({ name: "strong", url: "http://127.0.0.1:1112" });
  serviceWall().reportBlock("youtube", getRoute("weak").id, "http_429");
  expect(chooseYouTubeExit({ purpose: "youtube.check", background: true }).route).toMatchObject({ name: "strong" });
});

afterEach(() => rmSync(join(dataDir, "service-wall.json"), { force: true }));
