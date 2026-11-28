import { afterEach, expect, test } from "bun:test";
import { db } from "@/db";
import { egressRoutes, egressRules } from "@/db/schema";
import { createRoute, putRule, __resetEgressForTests } from "@/egress/store";
import { __resetEngineUpdatesForTests, checkEngineUpdates } from "@/lib/engineUpdates";
import { __resetSettingsForTests, updateSettings } from "@/settings";

afterEach(() => { db.delete(egressRules).run(); db.delete(egressRoutes).run(); __resetEgressForTests(); __resetEngineUpdatesForTests(); __resetSettingsForTests(); });
test("engine release check uses update.check proxy by default", async () => {
  let hits = 0;
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { hits++; return Response.json([{ tag_name: "b2" }]); } });
  try {
    updateSettings({ "stack.updates.enabled": true });
    const route = createRoute({ name: "update-proxy", url: `http://127.0.0.1:${proxy.port}` });
    putRule({ match: { kind: "purpose", purpose: "update.check" }, route: route.id, strict: false });
    await checkEngineUpdates({ force: true });
    expect(hits).toBeGreaterThan(0);
  } finally { proxy.stop(true); }
});
