import { afterEach, expect, test } from "bun:test";
import { db } from "@/db";
import { egressRoutes, egressRules } from "@/db/schema";
import { createRoute, __resetEgressForTests } from "@/egress/store";
import { createStackYouTubeReader } from "@/youtube/stackReader";

afterEach(() => { db.delete(egressRules).run(); db.delete(egressRoutes).run(); __resetEgressForTests(); });

test("the Stack reader resolves and exposes one route without contacting a service", () => {
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("fixture") });
  try {
    createRoute({ name: "reader-route", url: `http://127.0.0.1:${proxy.port}` });
    const reader = createStackYouTubeReader({ egress: "reader-route" });
    expect(reader.route).toBe("reader-route");
  } finally { proxy.stop(true); }
});
