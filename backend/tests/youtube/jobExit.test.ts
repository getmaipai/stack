import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "@/lib/paths";
import { db } from "@/db";
import { egressRoutes, egressRules } from "@/db/schema";
import { createRoute, putRule, __resetEgressForTests } from "@/egress/store";
import { chooseYouTubeExit } from "@/egress/serviceWall/exits";
import { classifyHost } from "@/egress/serviceWall/hosts";
import { resetServiceWallForTests } from "@/egress/serviceWall/wall";

afterEach(() => { db.delete(egressRules).run(); db.delete(egressRoutes).run(); __resetEgressForTests(); resetServiceWallForTests(); });

test("YouTube jobs have distinct purposes and use their own purpose rules", () => {
  expect(classifyHost("madeup.fixture.invalid", "youtube.save")?.group).toBe("youtube");
  expect(classifyHost("madeup.fixture.invalid", "youtube.check")?.group).toBe("youtube");
  createRoute({ name: "save-route", url: "http://127.0.0.1:1111" });
  createRoute({ name: "check-route", url: "http://127.0.0.1:1112" });
  putRule({ match: { kind: "purpose", purpose: "youtube.save" }, route: "save-route", strict: false });
  putRule({ match: { kind: "purpose", purpose: "youtube.check" }, route: "check-route", strict: false });
  expect(chooseYouTubeExit({ purpose: "youtube.save", background: true }).route).toMatchObject({ name: "save-route" });
  expect(chooseYouTubeExit({ purpose: "youtube.check", background: true }).route).toMatchObject({ name: "check-route" });
});

test("a background job inherits a non-direct youtube purpose rule", () => {
  createRoute({ name: "shared-route", url: "http://127.0.0.1:1111" });
  putRule({ match: { kind: "purpose", purpose: "youtube" }, route: "shared-route", strict: false });
  expect(chooseYouTubeExit({ purpose: "youtube.check", background: true }).route).toMatchObject({ name: "shared-route" });
});

test("a non-strict direct youtube rule does not pin background work to direct", () => {
  createRoute({ name: "vpn", url: "http://127.0.0.1:1111" });
  putRule({ match: { kind: "purpose", purpose: "youtube" }, route: "direct", strict: false });
  expect(chooseYouTubeExit({ purpose: "youtube.check", background: true }).route).toMatchObject({ name: "vpn" });
});

test("background jobs inherit strict youtube rules including direct, and media.fetch rules", () => {
  createRoute({ name: "vpn", url: "http://127.0.0.1:1111" });
  putRule({ match: { kind: "purpose", purpose: "youtube" }, route: "direct", strict: true });
  expect(chooseYouTubeExit({ purpose: "youtube.check", background: true }).route).toBe("direct");
  db.delete(egressRules).run();
  putRule({ match: { kind: "purpose", purpose: "media.fetch" }, route: "vpn", strict: true });
  expect(chooseYouTubeExit({ purpose: "youtube.save", background: true }).route).toMatchObject({ name: "vpn" });
});

afterEach(() => rmSync(join(dataDir, "service-wall.json"), { force: true }));
