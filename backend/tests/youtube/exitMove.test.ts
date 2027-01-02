import { afterEach, expect, test } from "bun:test";
import { dataDir } from "@/lib/paths";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { db } from "@/db";
import { egressRoutes, egressRules } from "@/db/schema";
import { createRoute, getRoute, putRule, __resetEgressForTests } from "@/egress/store";
import { chooseYouTubeExit } from "@/egress/serviceWall/exits";
import { __setServiceWallForTests, resetServiceWallForTests, ServiceWall, serviceWall } from "@/egress/serviceWall/wall";
afterEach(() => { db.delete(egressRules).run(); db.delete(egressRoutes).run(); __resetEgressForTests(); resetServiceWallForTests(); });
test("a blocked preferred VPN moves to healthy VPN, and a strict rule refuses", () => {
  createRoute({ name: "one", url: "http://127.0.0.1:1111" }); createRoute({ name: "two", url: "http://127.0.0.1:1112" });
  putRule({ match: { kind: "purpose", purpose: "youtube.check" }, route: "one", strict: false });
  serviceWall().reportBlock("youtube", getRoute("one").id, "http_429");
  expect(chooseYouTubeExit({ purpose: "youtube.check", background: true }).route).toMatchObject({ name: "two" });
  putRule({ match: { kind: "purpose", purpose: "youtube.check" }, route: "one", strict: true });
  expect(() => chooseYouTubeExit({ purpose: "youtube.check", background: true })).toThrow("resting on one");
});
test("a person without any rule moves off resting direct, then returns after the rest ends", () => {
  createRoute({ name: "one", url: "http://127.0.0.1:1111" });
  const dir = mkdtempSync(join(tmpdir(), "exit-move-"));
  resetServiceWallForTests();
  let now = 1_000_000;
  const wall = new ServiceWall({ file: join(dir, "wall.json"), now: () => now });
  __setServiceWallForTests(wall);
  expect(chooseYouTubeExit({ purpose: "youtube", background: false }).route).toBe("direct");
  wall.reportBlock("youtube", "direct", "http_429");
  expect(chooseYouTubeExit({ purpose: "youtube", background: false }).route).toMatchObject({ name: "one" });
  now += 24 * 60 * 60_000;
  expect(chooseYouTubeExit({ purpose: "youtube", background: false }).route).toBe("direct");
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => rmSync(join(dataDir, "service-wall.json"), { force: true }));
