import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "@/lib/paths";
import { db } from "@/db";
import { egressRoutes, egressRules } from "@/db/schema";
import { createRoute, getRoute, __resetEgressForTests } from "@/egress/store";
import { chooseYouTubeExit } from "@/egress/serviceWall/exits";
import { addFixtureHost, resetFixtureHosts } from "@/egress/serviceWall/hosts";
import { resetServiceWallForTests, serviceWall } from "@/egress/serviceWall/wall";
afterEach(() => { resetFixtureHosts(); db.delete(egressRules).run(); db.delete(egressRoutes).run(); __resetEgressForTests(); resetServiceWallForTests(); });
test("background work never moves onto direct and does not use a resting exit", () => {
  createRoute({ name: "one", url: "http://127.0.0.1:1111" });
  expect(chooseYouTubeExit({ purpose: "youtube.check", background: true }).route).not.toBe("direct");
  serviceWall().reportBlock("youtube", getRoute("one").id, "http_429");
  expect(() => chooseYouTubeExit({ purpose: "youtube.check", background: true })).toThrow("Every VPN exit");
});
test("a blocked ticket stops subsequent sends without any retry", async () => {
  addFixtureHost("send.fixture.invalid");
  let sends = 0;
  const ticket = await serviceWall().begin({ host: "send.fixture.invalid", purpose: "youtube", exit: "guard-test", background: false });
  sends++;
  ticket?.reply(429, "https://send.fixture.invalid/", null);
  await expect(serviceWall().begin({ host: "send.fixture.invalid", purpose: "youtube", exit: "guard-test", background: false })).rejects.toMatchObject({ code: "service_stopped" });
  expect(sends).toBe(1);
  ticket?.release();
});
test("person-started downloads may request image and stream bytes through the wall", async () => {
  addFixtureHost("image.fixture.invalid", "youtube", "image");
  const wall = serviceWall();
  const person = await wall.begin({ host: "image.fixture.invalid", purpose: "youtube.save", exit: "direct", background: true, personStarted: true });
  expect(person).not.toBeNull();
  person?.release();
  await expect(wall.begin({ host: "image.fixture.invalid", purpose: "youtube.check", exit: "direct", background: true })).rejects.toMatchObject({ code: "service_cap" });
});

afterEach(() => rmSync(join(dataDir, "service-wall.json"), { force: true }));
